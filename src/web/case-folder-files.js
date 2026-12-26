'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { archiveParts, component } = require('./handoff-case-package');
const { LIMITS } = require('./order-materials');

const PART_BYTES = 45 * 1024 * 1024;
const MAX_FILES = 1000;
const ddl = `
  CREATE TABLE IF NOT EXISTS case_folder_files (
    id UUID PRIMARY KEY, case_id INT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    slot TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL DEFAULT '',
    bytes INT NOT NULL CHECK (bytes BETWEEN 1 AND 12582912), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actor BIGINT NOT NULL, version INT NOT NULL, task_id UUID,
    state TEXT NOT NULL CHECK (state IN ('accepted','review','returned','superseded')),
    comment TEXT NOT NULL DEFAULT '', mime TEXT NOT NULL, sha256 TEXT NOT NULL,
    content BYTEA NOT NULL CHECK (octet_length(content) = bytes),
    UNIQUE (case_id,slot,path,name,version)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS case_folder_accepted ON case_folder_files(case_id,slot,path,name)
    WHERE state='accepted';
  CREATE UNIQUE INDEX IF NOT EXISTS case_folder_review ON case_folder_files(case_id,task_id,slot,path,name)
    WHERE state='review';
`;

function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
const digest = buffer => createHash('sha256').update(buffer).digest('hex');
const formats = {
  pdf:'application/pdf', doc:'application/msword', xls:'application/vnd.ms-excel',
  docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip:'application/zip', txt:'text/plain', xml:'application/xml',
  sig:'application/pkcs7-signature', p7s:'application/pkcs7-signature', sgn:'application/pkcs7-signature',
  jpg:'image/jpeg', jpeg:'image/jpeg', png:'image/png', gif:'image/gif', webp:'image/webp',
  heic:'image/heic', heif:'image/heif', avif:'image/avif', tif:'image/tiff', tiff:'image/tiff', bmp:'image/bmp',
  mp4:'video/mp4', mov:'video/quicktime', m4v:'video/x-m4v', webm:'video/webm'
};
const aliases = {
  xml:['text/xml'], zip:['application/x-zip-compressed'], mp4:['application/mp4'], m4v:['video/mp4'],
  sig:['application/x-pkcs7-signature','application/pgp-signature'], p7s:['application/x-pkcs7-signature'],
  sgn:['application/x-pkcs7-signature'], jpg:['image/jpg'], jpeg:['image/jpg'],
  docx:['application/zip'], xlsx:['application/zip']
};
const unsafe = /[\\/:*?"<>|\p{Cc}\p{Cs}\p{Bidi_Control}]/u;
const reserved = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$) *(?:\.|$)/i;
function part(value) {
  if (typeof value !== 'string' || value.length > 255) fail('Проверьте название файла или папки.');
  const name = value.normalize('NFC'), portable = name.normalize('NFKC');
  if (!name || Buffer.byteLength(name) > 255 || unsafe.test(portable) || reserved.test(portable) ||
      portable.trim() !== portable || portable.startsWith('.') || portable.endsWith('.')) {
    fail('Переименуйте файл или папку. Уберите служебные символы, точки и пробелы по краям.');
  }
  return name;
}
function subfolder(value = '') {
  if (value === '') return '';
  if (typeof value !== 'string' || Buffer.byteLength(value) > 768 || value.split('/').length > 16)
    fail('Сократите путь к документу.');
  return value.split('/').map(part).join('/');
}
function mimeFor(name, declared = '') {
  const ext = name.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  if (!Object.hasOwn(formats, ext)) fail('Выберите PDF, Word, Excel, изображение, ZIP, TXT, XML, подпись или видео MP4, MOV, M4V, WEBM.');
  if (typeof declared !== 'string' || declared.length > 255) fail('Некорректный тип документа.');
  const mime = declared.split(';', 1)[0].trim().toLowerCase();
  if (mime && mime !== 'application/octet-stream' && mime !== formats[ext] && !aliases[ext]?.includes(mime))
    fail('Расширение файла не совпадает с его типом.');
  return formats[ext];
}
function decode(value) {
  if (typeof value !== 'string' || !value || value.length % 4) fail('Не удалось прочитать файл.');
  if (value.length > 4 * Math.ceil(LIMITS.fileBytes / 3)) fail('Один файл может занимать до 12 МБ.', 413);
  const buffer = Buffer.from(value,'base64');
  if (!buffer.length || buffer.toString('base64') !== value) fail('Не удалось прочитать файл. Выберите его заново.');
  return buffer;
}

// The caller holds the case row lock through COMMIT. Versions are append-only:
// existing invitations still point at the same bytes after a later replacement.
async function upload(db, { caseId, actor, slot, taskId = null, body }) {
  const name = part(body.name), path = subfolder(body.path), mime = mimeFor(name, body.mime);
  const bytes = decode(body.base64), hash = digest(bytes);
  const state = taskId ? 'review' : 'accepted';
  const params = [caseId,slot,path,name];
  const { rows } = await db.query(`SELECT id,version,state,task_id,sha256 FROM case_folder_files
    WHERE case_id=$1 AND slot=$2 AND path=$3 AND name=$4 ORDER BY version DESC`, params);
  const previous = rows.find(row => row.state === state && (!taskId || row.task_id === taskId));
  if (previous?.sha256 === hash) return { id:previous.id, duplicate:true };

  const { rows:[usage] } = await db.query(`SELECT COUNT(*)::int AS count, COALESCE(SUM(bytes),0) AS bytes
    FROM case_folder_files WHERE case_id=$1`, [caseId]);
  if (Number(usage.bytes) + bytes.length > LIMITS.totalBytes) fail('В папке с учётом всех версий можно хранить до 100 МБ.', 413);
  if (usage.count >= MAX_FILES) fail('В папке уже 1000 файлов с учётом версий.', 413);
  if (previous) await db.query("UPDATE case_folder_files SET state='superseded' WHERE id=$1",[previous.id]);
  const id = randomUUID();
  await db.query(`INSERT INTO case_folder_files(case_id,slot,path,name,id,actor,task_id,version,state,bytes,mime,sha256,content)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [...params,id,actor,taskId,(rows[0]?.version || 0) + 1,state,bytes.length,mime,hash,bytes]);
  return { id, duplicate:false };
}

async function review(db, { caseId, taskId, accept, comment = '' }) {
  const params = [caseId,taskId];
  if (accept) {
    const { rows } = await db.query(`SELECT a.id, a.version > f.version AS newer
      FROM case_folder_files f JOIN case_folder_files a USING(case_id,slot,path,name)
      WHERE f.case_id=$1 AND f.task_id=$2 AND f.state='review' AND a.state='accepted'`, params);
    if (rows.some(row => row.newer)) fail('В папке уже есть более новая версия документа. Верните задание на уточнение.', 409);
    if (rows.length) await db.query("UPDATE case_folder_files SET state='superseded' WHERE id=ANY($1::uuid[])",[rows.map(row => row.id)]);
  }
  const result = await db.query(`UPDATE case_folder_files SET state=$3, comment=$4
    WHERE case_id=$1 AND task_id=$2 AND state='review' RETURNING id`,
    [...params,accept ? 'accepted' : 'returned',comment || '']);
  if (!result.rows.length) fail('Нет файлов на проверке. Обновите папку.', 409);
}

async function original(db, caseId, file) {
  const { rows:[row] } = await db.query(`SELECT name,path,slot,bytes,sha256,content FROM case_folder_files
    WHERE case_id=$1 AND id=$2`, [caseId,file.id]);
  if (!row || row.name !== file.name || row.path !== file.path || row.slot !== file.slot || row.bytes !== file.bytes ||
      !(row.content instanceof Uint8Array) || row.content.length !== row.bytes || digest(row.content) !== row.sha256)
    fail('Не удалось подтвердить целостность оригинала. Обновите папку.', 409);
  return Buffer.isBuffer(row.content) ? row.content : Buffer.from(row.content);
}

function safeLabel(value) {
  const label = component(value, 'Документы').replace(/\p{Bidi_Control}/gu, '').replace(/^\.+/, '').trim();
  try { return part(label); } catch { return 'Документы'; }
}

// The ZIP encoder uses stored entries. Include both UTF-8 headers and the
// end-of-directory record when deciding which Telegram message to use.
function archives(files) {
  const groups = [[]], seen = new Set(), dirs = new Set();
  let length = 22;
  for (const file of files) {
    const path = [safeLabel(file.label), file.path, file.name].filter(Boolean).join('/');
    const key = path.toLowerCase(), segments = key.split('/');
    segments.pop();
    while (segments.length) {
      const prefix = segments.join('/');
      if (seen.has(prefix)) fail('Имя файла совпадает с папкой. Скачайте документы по отдельности.', 409);
      dirs.add(prefix);
      segments.pop();
    }
    if (seen.has(key) || dirs.has(key)) fail('В архиве совпадают пути документов. Скачайте их по отдельности.', 409);
    seen.add(key);
    const size = file.bytes + 76 + 2 * Buffer.byteLength(path);
    if (length + size > PART_BYTES) { groups.push([]); length = 22; }
    length += size;
    groups.at(-1).push({path, bytes:file.bytes, load:file.load});
  }
  return groups;
}

async function send(db, { caseId, actor, org, files, zip, telegram, authorize }) {
  if (!/^[1-9]\d{0,15}$/.test(String(actor)) || !Number.isSafeInteger(Number(actor))) fail('Требуется личный чат с ботом.', 403);
  if (!Array.isArray(files) || !files.length || files.length > MAX_FILES || (!zip && files.length !== 1))
    fail('Проверьте выбранные файлы.');
  let total = 0;
  const items = files.map(file => {
    if (part(file.name) !== file.name || subfolder(file.path) !== file.path ||
        !Number.isSafeInteger(file.bytes) || file.bytes <= 0 || file.bytes > LIMITS.fileBytes)
      fail('Проверьте выбранные файлы.');
    mimeFor(file.name);
    total += file.bytes;
    return { ...file, load:() => original(db,caseId,file) };
  });
  if (total > LIMITS.totalBytes) fail('Слишком много документов для отправки.', 413);
  const groups = zip ? archives(items) : [items];
  for (const [index, group] of groups.entries()) {
    const suffix = groups.length > 1 ? ' — часть ' + (index + 1) + ' из ' + groups.length : '';
    const filename = zip ? safeLabel(org) + ' — дело №' + caseId + suffix + '.zip' : group[0].name;
    // Finish reading and verifying each bounded part before handing a stream to
    // Telegram. Avoid a second contiguous copy of every original in the ZIP.
    const chunks = [];
    if (zip) { for await (const chunk of archiveParts(group)) chunks.push(chunk); }
    else chunks.push(await group[0].load());
    if (authorize && await authorize() === false) fail('Доступ к документам закрыт.', 403);
    const source = Readable.from(chunks);
    let receipt;
    try {
      receipt = await telegram.sendDocument(actor, { source, filename }, { caption:'Папка дела №' + caseId + suffix });
    } catch { /* Do not expose Telegram errors, credentials or filenames. */ }
    finally { source.destroy(); }
    if (!Number.isSafeInteger(receipt?.message_id) || receipt.message_id <= 0 ||
        (receipt.chat?.id != null && String(receipt.chat.id) !== String(actor)))
      fail('Telegram не подтвердил доставку' + (suffix ? ' части ' + (index + 1) + ' из ' + groups.length : '') + '. Проверьте личный чат с ботом.', 502);
  }
  return { parts:groups.length };
}

module.exports = { ddl, upload, review, send };
