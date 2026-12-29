// Передача клиента юристу + чек-листы юриста
const pool = require('../db/pool');
const { LISTS, STAGES, pickChecklist, flagLabels, checklistExists } = require('../checklists');
const { canManageCases, canAccessCase } = require('./auth');
const { asyncHandler } = require('./http-errors');

let handoffTablesReady;
function ensureTables() {
  if (handoffTablesReady) return handoffTablesReady;
  handoffTablesReady = pool.query(`
    CREATE TABLE IF NOT EXISTS audits (
      id         SERIAL PRIMARY KEY,
      order_id   INT,
      text       TEXT,
      chat_id    BIGINT,
      msg_ids    BIGINT[] DEFAULT '{}',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE audits ADD COLUMN IF NOT EXISTS report_data JSONB;
    ALTER TABLE audits ADD COLUMN IF NOT EXISTS draft_id UUID;
    CREATE UNIQUE INDEX IF NOT EXISTS audits_draft_id ON audits(draft_id);
    CREATE TABLE IF NOT EXISTS staff (
      tg_id      BIGINT PRIMARY KEY,
      name       TEXT NOT NULL,
      username   TEXT,
      role       TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS cases (
      id            SERIAL PRIMARY KEY,
      order_id      INT,
      lawyer_tg_id  BIGINT,
      lawyer_name   TEXT,
      checklist_key TEXT,
      org TEXT, inn TEXT, client TEXT, phone TEXT, address TEXT,
      region TEXT, kind TEXT, service TEXT, priority TEXT, comment TEXT,
      audit_text    TEXT,
      data          JSONB DEFAULT '{}',
      done          INT DEFAULT 0,
      total         INT DEFAULT 0,
      created_by    BIGINT,
      created_at    TIMESTAMPTZ DEFAULT NOW(),
      completed_at  TIMESTAMPTZ
    );
    ALTER TABLE cases ADD COLUMN IF NOT EXISTS contacts JSONB DEFAULT '[]';
    ALTER TABLE cases ADD COLUMN IF NOT EXISTS checklist_revision INT NOT NULL DEFAULT 0;
    ALTER TABLE cases ADD COLUMN IF NOT EXISTS stage_history JSONB NOT NULL DEFAULT '[]';
  `).catch(function (error) { handoffTablesReady = null; throw error; });
  return handoffTablesReady;
}

async function saveAudit(orderId, text, chatId, msgIds, data) {
  // Храним ответы формы и роли вложений; сами изображения остаются в Telegram.
  const reportData = data ? Object.assign({}, data, { photos: (data.photos || []).map(function (p) {
    return { name: p.name || '', role: p.role || 'photo' };
  }) }) : null;
  if (reportData && data.documents) reportData.documents = data.documents.map(({ data: binary, source, ...meta }) => meta);
  await pool.query(
    'INSERT INTO audits (order_id, text, chat_id, msg_ids, report_data, draft_id) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(draft_id) DO NOTHING',
    [orderId || null, text, chatId, msgIds, reportData ? JSON.stringify(reportData) : null, data && data.draft_id || null]
  );
}

function guessRegion(address) {
  var a = (address || '').toLowerCase();
  if (a.indexOf('московская обл') !== -1 || a.indexOf(' мо,') !== -1 || a.indexOf('городской округ') !== -1) return 'МО';
  if (a.indexOf('москва') !== -1) return 'МСК';
  return 'МО';
}
function guessKind(t) {
  t = (t || '').toLowerCase();
  if (t.indexOf('табак') !== -1) return 'Табак';
  if (t.indexOf('общепит') !== -1) return 'Общепит';
  return 'Магазин';
}
function esc(s) { return String(s == null ? '' : s).replace(/[&<>]/g, function (ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]; }); }
function json(o) { return JSON.stringify(o).replace(/</g, '\\u003c'); }

function requireManager(req, res) {
  if (canManageCases(req.staff, req.tgUser && req.tgUser.id)) return true;
  res.status(403).json({ ok: false, code: 'CASE_FORBIDDEN', error: 'Передавать и распределять клиента может менеджер.' });
  return false;
}
function requireCase(req, res, row) {
  if (!row) { res.status(404).json({ ok: false, error: 'Клиент не найден.' }); return false; }
  if (canAccessCase(req.staff, req.tgUser && req.tgUser.id, row)) return true;
  res.status(403).json({ ok: false, code: 'CASE_FORBIDDEN', error: 'Этот клиент недоступен вашему аккаунту.' });
  return false;
}
// A visible editor checks for changes without calling prepare(), which can
// initialise an unconfigured profile. Note-only writes do not bump revision.
async function syncChecklist(req, res) {
  res.set('Cache-Control', 'no-store');
  const { case_id, revision, note } = req.body || {};
  if (req.query.sync !== '1' || Object.keys(req.query).length !== 2 ||
      !Number.isInteger(case_id) || case_id <= 0 || case_id > 2147483647 || String(case_id) !== req.query.case_id ||
      !Number.isSafeInteger(revision) || revision < 0 || typeof note !== 'string')
    return res.status(400).json({ ok:false, code:'invalid_sync' });
  const { rows:[row] } = await pool.query(`
    SELECT c.lawyer_tg_id, c.checklist_revision, c.checklist_key, s.role, s.approved,
      c.data->'_workspaceNote' = 'true'::jsonb AS note_protected,
      CASE WHEN c.checklist_revision <> $2 OR COALESCE(c.data->>'_comment','') <> $3
        THEN c.data - '_handoff' - '_lastClientAction' - '_workspaceNote' END AS changes,
      CASE WHEN c.checklist_revision <> $2 THEN c.stage_history END AS history,
      CASE WHEN $5::jsonb IS NOT NULL THEN $5::jsonb <> COALESCE((
        SELECT jsonb_agg(jsonb_build_array(r.id,to_char(r.deadline,'YYYY-MM-DD')) ORDER BY r.remind_on,r.id)
        FROM case_reminders r WHERE r.case_id=c.id AND r.done=false
      ),'[]'::jsonb) END AS reminders_changed
    FROM cases c LEFT JOIN staff s ON s.tg_id=$4 WHERE c.id=$1`,
    [case_id, revision, note, req.tgUser.id, Array.isArray(req.body.reminders) ? JSON.stringify(req.body.reminders) : null]);
  if (!requireCase(req, res, row)) return;
  if (!canAccessCase(row, req.tgUser.id, row)) return res.status(403).json({ ok:false, code:'CASE_FORBIDDEN' });
  if (req.workspaceAccess && !await req.workspaceAccess.recheck(res)) return;
  if (!checklistExists(row.checklist_key)) return res.status(409).json({ ok:false, code:'CHECKLIST_SETUP_REQUIRED' });
  // Reminder mutations do not increment the answer revision. Only request a
  // fresh authorized list if the active IDs or their deadlines changed.
  const reminders = row.reminders_changed ? { remindersChanged:true } : {};
  if (!row.changes) return res.json({ ok:true, changed:false, ...reminders });
  const events = (row.history || []).filter(event => event.revision > revision)
    .map(({from_stage,to_stage,at,name,source,revision}) => ({from_stage,to_stage,at,name,source,revision}));
  return res.json({ ok:true, changed:true, case_id, revision:row.checklist_revision, data:row.changes, events,
    noteProtected:row.note_protected === true, ...reminders });
}
function validCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T12:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function checklistCounts(client, data) {
  if (!checklistExists(client.checklist_key)) return null;
  const list = LISTS[client.checklist_key];
  const items = list.passport.concat(list.sections.flatMap(section => section.i)).filter(item =>
    !item.when || Object.entries(item.when).every(([key, expected]) => key === 'svc'
      ? client.service === expected : data[key] === expected || data[key] === undefined && !item.strict));
  const { isChecklistItemResolved } = require('../checklist-progress');
  const resolved = item => isChecklistItemResolved(item, data[item.id], validCalendarDate);
  return { done: items.filter(resolved).length, total: items.length };
}

function caseText(c) {
  var icon = { 'Общепит': '🍺', 'Магазин': '🛒', 'Табак': '🚬' }[c.kind] || '📦';
  var L = [];
  L.push('⚖️ <b>Клиент передан юристу</b>');
  L.push(icon + ' <b>' + esc(c.kind) + ' · ' + esc(c.region) + ' · ' + esc(c.service) + '</b>');
  L.push('');
  L.push('🏢 <b>' + esc(c.org) + '</b>');
  if (c.inn) L.push('ИНН: <code>' + esc(c.inn) + '</code>');
  var cl = Array.isArray(c.contacts) && c.contacts.length ? c.contacts : [{ name: c.client, phone: c.phone }];
  cl.forEach(function (x) {
    var line = [x.name, x.phone, x.tg ? (String(x.tg).charAt(0) === '@' ? x.tg : '@' + x.tg) : ''].filter(Boolean).map(esc).join(', ');
    if (line) L.push('👤 ' + line);
  });
  if (c.address) L.push('📍 Адрес: ' + esc(c.address));
  if (c.priority) L.push('⚡ Приоритет: ' + esc(c.priority));
  L.push('⚖️ Юрист: ' + esc(c.lawyer_name));
  if (c.audit_text) { L.push(''); L.push('🔍 <b>Комментарий аудитора:</b>'); var at = String(c.audit_text).replace(/[*_`]/g, ''); L.push(esc(at.length > 1500 ? at.slice(0, 1500) + '…' : at)); }
  if (c.comment) { L.push(''); L.push('💬 <b>Комментарий менеджера:</b>'); L.push(esc(c.comment)); }
  L.push(''); L.push('#заявка' + c.id);
  return L.join('\n');
}


// ── Отчёты из чата замеров: запоминание, поиск, импорт выгрузки ─────────
let reportsReady = null;
function ensureReports() {
  if (!reportsReady) {
    reportsReady = initializeReports().catch(function (err) {
      reportsReady = null;
      throw err;
    });
  }
  return reportsReady;
}

async function initializeReports() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Один запуск DDL даже при одновременном старте нескольких контейнеров.
    await client.query('SELECT pg_advisory_xact_lock(108, 1)');
    await client.query(`
    CREATE TABLE IF NOT EXISTS reports (
      id         SERIAL PRIMARY KEY,
      chat_id    BIGINT,
      first_id   BIGINT,
      msg_ids    BIGINT[] DEFAULT '{}',
      text       TEXT DEFAULT '',
      author     TEXT,
      author_id  BIGINT,
      mgid       TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (chat_id, first_id)
    );
    CREATE INDEX IF NOT EXISTS reports_chat_time ON reports (chat_id, created_at DESC);
    ALTER TABLE reports ADD COLUMN IF NOT EXISTS reply_to BIGINT;
    ALTER TABLE reports ADD COLUMN IF NOT EXISTS last_message_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS reports_reply ON reports (chat_id, reply_to);
    `);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally { client.release(); }
}

var MERGE_SEC = 180; // сообщения одного автора подряд в пределах 3 минут — один отчёт

async function withReportChat(chatId, action) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Capture and history import must agree on message ownership even when
    // an album arrives while its history file is being imported.
    await client.query('SELECT pg_advisory_xact_lock(116,hashtext($1))', [String(chatId)]);
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

function startsReport(text) {
  return isOrderCard(text) || /Новая форма заполнена|Наименование организации|ИНН[^0-9]{0,6}[0-9]{10}/i.test(text || '');
}

async function addToReports(chatId, msgId, text, author, authorId, mgid, date, replyTo) {
  await ensureReports();
  return withReportChat(chatId, async function (db) {
    var when = date || new Date();
    if ((await db.query('SELECT id FROM reports WHERE chat_id=$1 AND $2=ANY(msg_ids) LIMIT 1', [chatId, msgId])).rows.length) return;
    var r = null;
    if (mgid) r = (await db.query('SELECT id FROM reports WHERE chat_id=$1 AND mgid=$2 ORDER BY id DESC LIMIT 1', [chatId, mgid])).rows[0];
    if (!r && !startsReport(text)) r = (await db.query(
      "SELECT id FROM reports WHERE chat_id=$1 AND (($5::bigint IS NOT NULL AND author_id=$5::bigint) OR ($5::bigint IS NULL AND author_id IS NULL AND author=$2)) AND COALESCE(last_message_at,created_at) >= $3::timestamptz - INTERVAL '" + MERGE_SEC + " seconds' AND COALESCE(last_message_at,created_at) <= $3::timestamptz + INTERVAL '5 seconds' AND reply_to IS NOT DISTINCT FROM $4::bigint AND id=(SELECT id FROM reports WHERE chat_id=$1 ORDER BY first_id DESC LIMIT 1)",
      [chatId, author, when, replyTo || null, authorId || null])).rows[0];
    if (r) {
      await db.query(
        "UPDATE reports SET msg_ids = array_append(msg_ids, $1), text = CASE WHEN $2 = '' THEN text WHEN text = '' THEN $2 ELSE text || E'\\n' || $2 END, mgid = COALESCE(mgid, $3), reply_to = COALESCE(reply_to, $5), last_message_at=GREATEST(COALESCE(last_message_at,created_at),$6::timestamptz) WHERE id=$4 AND NOT ($1 = ANY(msg_ids))",
        [msgId, text || '', mgid || null, r.id, replyTo || null, when]);
      return;
    }
    await db.query(
      'INSERT INTO reports (chat_id, first_id, msg_ids, text, author, author_id, mgid, created_at, reply_to,last_message_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$8) ON CONFLICT (chat_id, first_id) DO NOTHING',
      [chatId, msgId, [msgId], text || '', author, authorId || null, mgid || null, when, replyTo || null]);
  });
}

// Бот запоминает каждое сообщение в чате замеров
function setupReportsBot(bot) {
  ensureReports().catch(function (e) { console.error('reports table:', e.message); });
  bot.action(/^rq:(\d+)$/, async function (ctx) {
    var id = ctx.match[1];
    var actor = (await pool.query('SELECT * FROM staff WHERE tg_id=$1', [ctx.from.id])).rows[0];
    if (!canManageCases(actor, ctx.from.id)) return ctx.answerCbQuery('Распределять клиентов может менеджер.', { show_alert: true });
    var done = (await pool.query('SELECT lawyer_name FROM cases WHERE request_id=$1 ORDER BY id DESC LIMIT 1', [id])).rows[0];
    if (done) return ctx.answerCbQuery('Уже передано: ' + done.lawyer_name, { show_alert: true });
    try {
      await ctx.telegram.sendMessage(ctx.from.id, '⚖️ Распределить заявку', {
        reply_markup: { inline_keyboard: [[{ text: '📝 Открыть форму', web_app: { url: process.env.WEBAPP_URL + '/handoff?request_id=' + id } }]] }
      });
      await ctx.answerCbQuery('Форма отправлена вам в личку');
    } catch (e) {
      await ctx.answerCbQuery('Сначала напишите боту /start в личке', { show_alert: true });
    }
  });
  bot.action('noop', function (ctx) { return ctx.answerCbQuery(); });
  bot.action(/^rmd:(\d+)$/, async function (ctx) {
    try {
      if (!await require('./reminder-recipients').completeReminder(pool, ctx.match[1], ctx.from.id)) return ctx.answerCbQuery('Этот клиент недоступен вашему аккаунту.', { show_alert: true });
      var who = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ');
      try { await ctx.editMessageReplyMarkup({ inline_keyboard: [[{ text: '✅ Сделано · ' + who, callback_data: 'noop' }]] }); } catch (e) {}
      await ctx.answerCbQuery('Отмечено');
    } catch (e) { await ctx.answerCbQuery('Не получилось: ' + e.message.slice(0, 100), { show_alert: true }); }
  });
  bot.on('message', async function (ctx, next) {
    var cid = String(ctx.chat.id);
    if (cid === String(process.env.GROUP_CHAT_ID) || cid === String(process.env.CLIENTS_CHAT_ID)) {
      var m = ctx.message;
      var text = m.text || m.caption || '';
      var hasMedia = !!(m.photo || m.document || m.video || m.audio || m.voice || m.video_note || m.animation);
      if (text || hasMedia) {
        var author = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') || 'аудитор';
        try { await addToReports(ctx.chat.id, m.message_id, text, author, ctx.from.id, m.media_group_id, new Date(m.date * 1000), m.reply_to_message ? m.reply_to_message.message_id : null); }
        catch (e) { console.error('report save:', e.message); }
      }
    }
    return next();
  });
}

// Карточка заявки (от бота или старой формы), а не отчёт
function isOrderCard(t) { return /^[^\wА-Яа-я]*(Новая заявка|Заявка\s*#\d+)/i.test(t || '') || /Чей объект\s*:/.test(t || ''); }
function orderNum(t) { var m = String(t || '').match(/Заявка\s*#(\d+)/i); return m ? parseInt(m[1]) : null; }

// Новые отчёты передают услугу явно; старые остаются доступны по тексту.
function auditMetadata(a) {
  var data = a && a.report_data;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { data = null; } }
  var inspection = data && data.inspection || {};
  var allowed = ['Получение', 'Продление', 'Переоформление'];
  var text = String(a && a.text || '');
  var explicit = text.match(/(?:^|\n)\s*Услуга\s*:\s*(Получение|Продление|Переоформление)(?=\s|$|[.,;])/i);
  var source = explicit ? explicit[1] : text.slice(0, 300);
  var parsed = /переоформ/i.test(source) ? 'Переоформление' : /продлен/i.test(source) ? 'Продление' : /получен/i.test(source) ? 'Получение' : '';
  return {
    service: allowed.indexOf(inspection.service) !== -1 ? inspection.service : parsed,
    org: typeof inspection.org === 'string' ? inspection.org : '',
    address: typeof inspection.address === 'string' ? inspection.address : ''
  };
}

// Поиск: по адресу, названию, ИНН, #номеру заявки — по всем словам сразу
async function searchReports(q) {
  var words = String(q || '').toLowerCase().replace(/ё/g, 'е').split(/[\s,.;]+/).filter(function (w) { return w.length > 1 || /^\d+$/.test(w); }).slice(0, 6);
  var params = [], condA = [], condR = [];
  words.forEach(function (w) {
    params.push('%' + w.replace(/^#/, '') + '%');
    var n = '$' + params.length;
    condA.push("replace(lower(concat_ws(' ', a.text, o.address, o.object_name, o.owner_name, '#' || a.order_id)), 'ё', 'е') LIKE " + n);
    condR.push("replace(lower(concat_ws(' ', r.text, o2.address, o2.object_name, o2.owner_name, '#' || o2.id)), 'ё', 'е') LIKE " + n);
  });
  var workingChat = String(process.env.GROUP_CHAT_ID || '');
  params.push(/^-?[1-9]\d*$/.test(workingChat) ? workingChat : null);
  var replyChat = '$' + params.length + '::bigint';
  var sql =
    "SELECT 'a' AS src, a.id, a.text, a.created_at, a.order_id, o.address, NULL::text AS author " +
    "FROM audits a LEFT JOIN orders o ON o.id = a.order_id " + (condA.length ? 'WHERE ' + condA.join(' AND ') : '') +
    " UNION ALL " +
    "SELECT 'r', r.id, r.text, r.created_at, o2.id, o2.address, r.author FROM reports r " +
    "LEFT JOIN orders o2 ON o2.telegram_msg_id = r.reply_to AND r.chat_id = " + replyChat + " " +
    "WHERE r.text <> '' " + (condR.length ? 'AND ' + condR.join(' AND ') : '') +
    " ORDER BY created_at DESC LIMIT 20";
  var rows = (await pool.query(sql, params)).rows;
  for (var i = 0; i < rows.length; i++) {
    var it = rows[i];
    it.kind = it.src === 'r' && isOrderCard(it.text) ? 'order' : 'report';
    if (it.kind === 'order') {
      if (!it.order_id) it.order_id = orderNum(it.text);
      var full = await getReport('r', it.id);
      it.linked = full ? full.linked : 0;
    }
  }
  return rows;
}

// Отчёт + всё, что пришло ответом на него (для карточки заявки — сам отчёт аудитора)
async function getReport(src, id) {
  if (src === 'a') {
    var a = (await pool.query('SELECT * FROM audits WHERE id=$1', [id])).rows[0];
    return a ? { chat_id: a.chat_id, msg_ids: a.msg_ids, sources: [{ chat_id: a.chat_id, msg_ids: a.msg_ids || [] }], text: a.text, linked: 0, metadata: auditMetadata(a), report_data: a.report_data } : null;
  }
  var aggregate = await require('./legacy-report').loadReportAggregate(pool, id, { workingChatId: process.env.GROUP_CHAT_ID });
  if (!aggregate) return null;
  var { metadata_source, ...report } = aggregate;
  return Object.assign(report, { metadata: auditMetadata(metadata_source) });
}

// copyMessages preserves albums, but callers must provide the recipient's
// action buttons explicitly. Read this link from the saved audit, never from
// the manager's editable handoff form or a private source-chat message link.
function auditVideoUrl(report) {
  var data = report && report.report_data;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch (_) { return null; } }
  if (!data || data.ui_version !== 5) return null;
  var w = data.workflow || {};
  var value = Object.hasOwn(w, 'video_url') ? w.video_url : data.video_url;
  if (typeof value !== 'string' || !value.trim()) return null;
  try { var url = new URL(value); return url.protocol === 'https:' ? url.href : null; } catch (_) { return null; }
}

async function copyAuditPacket(telegram, target, audit) {
  var sources = new Map();
  [{ chat_id: audit.chat_id, msg_ids: (audit.msg_ids || []).concat(audit.extra || []) }].concat(audit.sources || []).forEach(function (source) {
    var chat = String(source.chat_id), ids = sources.get(chat) || [];
    sources.set(chat, Array.from(new Set(ids.concat((source.msg_ids || []).map(Number)))).sort(function (a, b) { return a - b; }));
  });
  var missing = 0;
  for (const [chat, ids] of sources) {
    if (ids.some(function (id) { return !Number.isSafeInteger(id) || id <= 0; })) throw new Error('Некорректный номер сообщения отчёта.');
    for (var offset = 0; offset < ids.length; offset += 100) {
      var batch = ids.slice(offset, offset + 100);
      var copied = await telegram.callApi('copyMessages', { chat_id: target, from_chat_id: chat, message_ids: batch });
      missing += batch.length - (Array.isArray(copied) ? copied.length : 0);
    }
  }
  if (missing) throw new Error('Telegram пропустил часть материалов отчёта.');
}

var RU_MONTHS = { 'января': 1, 'февраля': 2, 'марта': 3, 'апреля': 4, 'мая': 5, 'июня': 6, 'июля': 7, 'августа': 8, 'сентября': 9, 'октября': 10, 'ноября': 11, 'декабря': 12 };
function parseExportDate(body) {
  var m = body.match(/class="pull_right date details" title="([^"]+)"/);
  if (!m) return new Date(NaN);
  var t = m[1], p;
  var zone = t.match(/UTC([+-]\d{2}:\d{2})/i);
  var offset = zone ? zone[1] : '+03:00';
  if ((p = t.match(/(\d{1,2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2}):(\d{2})/))) {
    return new Date(p[3] + '-' + p[2] + '-' + ('0' + p[1]).slice(-2) + 'T' + p[4] + ':' + p[5] + ':' + p[6] + offset);
  }
  if ((p = t.match(/(\d{1,2}) ([а-я]+) (\d{4}), (\d{2}):(\d{2}):(\d{2})/i)) && RU_MONTHS[p[2].toLowerCase()]) {
    return new Date(p[3] + '-' + ('0' + RU_MONTHS[p[2].toLowerCase()]).slice(-2) + '-' + ('0' + p[1]).slice(-2) + 'T' + p[4] + ':' + p[5] + ':' + p[6] + offset);
  }
  return new Date(NaN);
}

// Разбор выгрузки Telegram Desktop (HTML или JSON)
function parseExport(buf, name) {
  var s = buf.toString('utf8');
  var out = [];
  function clean(h) {
    return h.replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '')
      .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim();
  }
  if (/\.json$/i.test(name) || s.trim().charAt(0) === '{') {
    var j = JSON.parse(s);
    (j.messages || []).forEach(function (m) {
      if (m.type !== 'message') return;
      var t = typeof m.text === 'string' ? m.text : (m.text || []).map(function (x) { return typeof x === 'string' ? x : x.text; }).join('');
      var sender = String(m.from_id || '');
      out.push({ id: m.id, date: /^\d+$/.test(String(m.date_unixtime || '')) ? new Date(Number(m.date_unixtime) * 1000) : new Date(m.date),
        author: m.from || '', authorId: /^user\d+$/.test(sender) ? sender.slice(4) : null, sender: sender,
        mgid: m.media_group_id ? String(m.media_group_id) : null,
        text: t, media: !!(m.photo || m.file), reply: m.reply_to_message_id || null });
    });
    return out;
  }
  var blocks = s.split(/<div class="message default clearfix( joined)?" id="message(-?\d+)">/);
  var lastAuthor = '';
  for (var i = 1; i + 2 < blocks.length; i += 3) {
    var id = parseInt(blocks[i + 1]);
    var body = blocks[i + 2];
    var fm = body.match(/<div class="from_name">\s*([\s\S]*?)\s*<\/div>/);
    if (fm) lastAuthor = clean(fm[1]).replace(/\s+\d{2}\.\d{2}\.\d{4}.*$/, '');
    var date = parseExportDate(body);
    var tm = body.match(/<div class="text">([\s\S]*?)<\/div>/);
    var media = /class="media_wrap|class="photo_wrap|class="media clearfix/.test(body);
    var rm = body.match(/class="reply_to details"[\s\S]{0,300}?go_to_message(-?\d+)/);
    out.push({ id: id, date: date, author: lastAuthor, text: tm ? clean(tm[1]) : '', media: media, reply: rm ? parseInt(rm[1]) : null });
  }
  return out;
}

async function importReportMessages(chatId, prepared, options) {
  if (!chatId) throw new Error('Чат для импорта не настроен.');
  return withReportChat(chatId, function (db) {
    return require('./report-import-store').importPreparedReports(db, chatId, prepared, options);
  });
}

function adminImportPage(msg, isErr) {
  return '<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Импорт чатов</title>' +
    '<style>body{font-family:-apple-system,sans-serif;background:#0f172a;color:#f1f5f9;padding:32px;max-width:640px;margin:0 auto;line-height:1.5}a{color:#94a3b8}' +
    '.card{background:#1e293b;border:1px solid #334155;border-radius:14px;padding:24px;margin-top:16px}input{margin:14px 0;color:#f1f5f9}' +
    'button{padding:12px 20px;background:#6366f1;color:#fff;border:0;border-radius:10px;font-size:15px;cursor:pointer}.ok{color:#22c55e;font-weight:600}.err{color:#f87171;font-weight:600}button:disabled{opacity:.6}#fc{color:#94a3b8;font-size:13px}ol{padding-left:20px;color:#cbd5e1}</style></head><body>' +
    '<a href="/admin">← Назад</a><h1 style="margin-top:12px">Импорт истории чатов</h1>' +
    (msg ? '<p class="' + (isErr ? 'err' : 'ok') + '">' + esc(msg) + '</p>' : '') +
    '<div class="card"><ol><li>Telegram Desktop → нужный чат → ⋮ → «Экспорт истории чата».</li><li>Снять все галочки (фото, файлы не нужны), формат HTML или JSON.</li>' +
    '<li>Загрузить сюда все файлы <b>messages*.html</b> или <b>result.json</b>.</li></ol>' +
    '<form method="POST" action="/admin/import" enctype="multipart/form-data" onsubmit="var f=document.getElementById(\'fi\');if(!f.files.length){alert(\'Сначала выберите файлы\');return false}var b=document.getElementById(\'sb\');b.disabled=true;b.textContent=\'Загружаю, не закрывайте страницу…\'">' +
    '<p style="margin-top:14px"><b>Какой чат загружаете:</b></p>' +
    '<label style="display:block;margin:6px 0"><input type="radio" name="chat" value="zamery" checked style="margin:0 8px 0 0">Замеры (отчёты аудиторов)</label>' +
    '<label style="display:block;margin:6px 0"><input type="radio" name="chat" value="clients" style="margin:0 8px 0 0">Заявки по клиенту</label>' +
    '<input id="fi" type="file" name="files" multiple accept=".html,.json" onchange="document.getElementById(\'fc\').textContent=this.files.length?\'Выбрано файлов: \'+this.files.length:\'\'"><div id="fc"></div><br>' +
    '<button id="sb" type="submit">Загрузить</button></form>' +
    '<p style="color:#94a3b8;font-size:13px">Повторная загрузка не создаёт дублей.</p></div></body></html>';
}

function setupReportsWeb(app) {
  setupRequestsWeb(app);
  ensureReports().catch(function (e) { console.error('reports table:', e.message); });

  app.get('/api/reports/get', async function (req, res) {
    if (!requireManager(req, res)) return;
    try {
      var r = await getReport(req.query.src, parseInt(req.query.id));
      if (!r) return res.json({ ok: false });
      res.json({ ok: true, text: r.text || '', metadata: r.metadata, files: r.sources ? r.sources.reduce(function (count, source) { return count + source.msg_ids.length; }, 0) : (r.msg_ids || []).length + (r.extra || []).length });
    } catch (e) { console.error(e); res.json({ ok: false, error: e.message }); }
  });

  app.get('/api/reports/search', async function (req, res) {
    if (!requireManager(req, res)) return;
    try { res.json({ ok: true, items: await searchReports(req.query.q) }); }
    catch (e) { console.error(e); res.json({ ok: false, error: e.message }); }
  });

  function auth(req, res, next) { if (req.session && req.session.auth) return next(); res.redirect('/admin/login'); }
  app.get('/admin/import', auth, function (req, res) { res.send(adminImportPage()); });
  const importUploads = require('./report-import-upload').createReportImportUpload({
    sendError: function (req, res, message, status) { return res.status(status).send(adminImportPage(message, true)); }
  });
  app.post('/admin/import', auth, importUploads, async function (req, res) {
    const work = req.reportImportWork;
    function aborted() { return !!(work && work.aborted); }
    try {
      var files = req.files || [];
      if (!files.length) return res.send(adminImportPage('Файлы не выбраны. Нажмите «Выберите файлы» и отметьте messages.html.', true));
      const prepared = await require('./report-import-spool').prepareReportImport(files, {
        parseExport: parseExport, startsReport: startsReport, parentDirectory: work.directory, isAborted: aborted
      });
      if (aborted()) throw Object.assign(new Error('Импорт прерван.'), { code: 'UPLOAD_ABORTED' });
      await ensureReports(); await ensureTables(); await ensureRequests();
      var chatId = req.body.chat === 'clients' ? process.env.CLIENTS_CHAT_ID : process.env.GROUP_CHAT_ID;
      var imported = await importReportMessages(chatId, prepared, { isAborted: aborted });
      var cnt = (await pool.query('SELECT COUNT(*)::int AS c FROM reports WHERE chat_id=$1', [chatId])).rows[0].c;
      if (!aborted() && !res.destroyed) res.send(adminImportPage('Готово. Файлов: ' + files.length + ', сообщений: ' + imported.messages + ', отчётов загружено: ' + imported.added + '. Всего в базе: ' + cnt + '.'));
    } catch (e) {
      console.error('import:', e.code || e.message);
      if (!aborted() && !res.destroyed) {
        const message = e.code === 'ENOSPC' ? 'Недостаточно места для импорта. Повторите позже.' :
          /некорректным номером или датой|не больше 50 МБ|Проверьте файлы импорта/.test(e.message || '') ? e.message : 'Не удалось прочитать файлы или сохранить импорт. Проверьте выгрузку и повторите.';
        res.status(e.code === 'ENOSPC' ? 503 : 400).send(adminImportPage('Ошибка: ' + message, true));
      }
    } finally { await require('./report-import-upload').cleanupReportImport(req).catch(function (error) { console.error('import cleanup:', error.code || 'error'); }); }
  });
}


// ── Заявки по клиенту: нераспределённые ───────────────────────────────
var REQ_RE = 'Новая форма заполнена|Наименование организации|ИНН[^0-9]{0,6}[0-9]{10}';
// Служебные сообщения нашего бота — только по заголовку в начале сообщения,
// иначе выпадали настоящие заявки со словами «запросить документы» в комментарии
var NOT_REQ_RE = '^[^А-Яа-яЁёA-Za-z0-9]*(Клиент передан юристу|У вас новый клиент|Чек-лист выполнен|Красный флаг ЕГРН|Запросить документы у клиента|Заявление подано|Проверить решение|Заявка не распределена)';

function parseRequest(text) {
  var t = String(text || '');
  var f = {};
  function grab(re) { var m = t.match(re); return m ? m[1].replace(/^[\s:]+/, '').trim() : ''; }
  f.client = grab(/Имя клиента\s*:([^\n]*)/i) || grab(/Клиент\s*:([^\n+\d]*)/i);
  f.phone = grab(/Номер\s*:([^\n]*)/i) || (t.match(/\+?[78][\s\-()]*\d{3}[\s\-()]*\d{3}[\s\-]*\d{2}[\s\-]*\d{2}/) || [''])[0];
  f.org = grab(/Наименование организации\s*:([^\n]*)/i);
  if (!f.org) {
    // все юрлица из текста: «ИП Залевич», «ООО ХУКА ЗИЛАРТ»…
    var orgs = (t.match(/^[ \t]*(?:ООО|ИП|АО|ПАО|ЗАО)[ \t]*[^\n]+/gim) || []).map(function (x) { return x.trim(); });
    if (orgs.length) f.org = orgs.filter(function (x, i) { return orgs.indexOf(x) === i; }).join(', ');
  }
  f.inn = grab(/ИНН[^\d\n]*(\d{10,12})/i);
  f.city = grab(/Город\s*:([^\n]*)/i);
  f.address = grab(/Адрес лицензирования\s*:([^\n]*)/i) || grab(/Адрес\s*:([^\n]*)/i);
  var kind = grab(/Вид объекта\s*:([^\n]*)/i) || t.slice(0, 200);
  // Вид: слово «табак» → табак; явно указанный общепит/магазин важнее ключевых слов;
  // иначе табак узнаём по ХМ / Хука Маркет / вейп / никотин (кальянные — это общепит)
  var TOBACCO = /табак|хука[ -]?маркет|hookah[ -]?market|вейп|никотин|(^|[^А-Яа-яЁёA-Za-z])ХМ([^А-Яа-яЁёA-Za-z]|$)/i;
  if (/табак/i.test(kind)) f.kind = 'Табак';
  else if (/общепит/i.test(kind)) f.kind = 'Общепит';
  else if (/магазин|розниц/i.test(kind) && !TOBACCO.test(t)) f.kind = 'Магазин';
  else if (TOBACCO.test(t)) f.kind = 'Табак';
  else f.kind = /магазин|розниц/i.test(kind) ? 'Магазин' : /общепит|кафе|бар|ресторан|кальян/i.test(kind) ? 'Общепит' : '';
  var svc = grab(/Услуга\s*:([^\n]*)/i) || t.slice(0, 200);
  f.service = /переоформ/i.test(svc) ? 'Переоформление' : /продлен/i.test(svc) ? 'Продление' : /получен/i.test(svc) ? 'Получение' : '';
  var where = (f.city + ' ' + f.address).toLowerCase();
  var NB = '[^А-Яа-яЁёA-Za-z]';
  var hasSpb = new RegExp('(^|' + NB + ')(спб|питер)(' + NB + '|$)|санкт', 'i').test(t);
  var hasMsk = new RegExp('(^|' + NB + ')мск(' + NB + '|$)', 'i').test(t);
  var hasMo = new RegExp('(^|' + NB + ')мо(' + NB + '|$)', '').test(t) || /московская обл|городской округ/i.test(t);
  f.region = /московская обл|городской округ/.test(where) ? 'МО' : /москва/.test(where) ? 'МСК'
    : hasMsk ? 'МСК' : hasMo ? 'МО' : hasSpb ? 'СПб' : (f.city ? 'МО' : '');
  if (hasSpb && f.region !== 'СПб') f.regions = [f.region, 'СПб'].join(' + ');

  // Несколько объектов: строки вида «ХМ МСК «Адрес»» или с адресом в кавычках
  var objs = (t.match(/^[ \t]*(?:ХМ|ТТ|Объект|Магазин|Кафе|Бар)[ \t]+[^\n]*[«"][^\n]*$/gim) || []).map(function (x) { return x.trim(); });
  if (objs.length > 1) f.objects = objs;
  f.priority = /горящ|срочно/i.test(t) ? '🔥 горящий' : '';
  var comment = [];
  if (f.objects) comment.push('Объекты (' + f.objects.length + '):\n' + f.objects.map(function (x) { return '• ' + x; }).join('\n'));
  var aud = grab(/Аудит\s*:([^\n]*)/i); if (aud) comment.push('Аудит: ' + aud);
  var com = grab(/Комментари[ий]\s*:([^\n]*)/i); if (com) comment.push(com);
  var osob = grab(/Особые услуги\s*:([^\n]*)/i); if (osob) comment.push('Особые услуги: ' + osob);
  var tech = grab(/Техническое описание\s*:([^\n]*)/i); if (tech) comment.push('Техническое описание: ' + tech);
  var zones = grab(/Зоны запрета\s*:([^\n]*)/i); if (zones) comment.push('Зоны запрета: ' + zones);
  var amo = (t.match(/https?:\/\/\S*amocrm\S*/i) || [''])[0]; if (amo) comment.push('AmoCRM: ' + amo);
  f.comment = comment.join('\n');
  Object.keys(f).forEach(function (k) { if (!f[k]) delete f[k]; });
  return f;
}

async function ensureRequests() {
  await pool.query(`
    ALTER TABLE reports ADD COLUMN IF NOT EXISTS dismissed BOOLEAN DEFAULT false;
    ALTER TABLE cases ADD COLUMN IF NOT EXISTS request_id INT;
    ALTER TABLE reports ADD COLUMN IF NOT EXISTS incoming_key TEXT;
    CREATE INDEX IF NOT EXISTS reports_incoming_key ON reports(incoming_key);
  `);
}

async function listRequests(q, limit) {
  var params = [process.env.CLIENTS_CHAT_ID, REQ_RE, NOT_REQ_RE];
  var where = '';
  String(q || '').toLowerCase().replace(/ё/g, 'е').split(/[\s,.;]+/).filter(function (w) { return w.length > 1; }).slice(0, 5).forEach(function (w) {
    params.push('%' + w + '%');
    where += " AND replace(lower(r.text), 'ё', 'е') LIKE $" + params.length;
  });
  var sql = "SELECT r.id, r.text, r.created_at, r.author FROM reports r " +
    "WHERE r.chat_id = $1 AND NOT COALESCE(r.dismissed, false) AND r.text ~* $2 AND NOT (r.text ~* $3) " +
    "AND NOT EXISTS (SELECT 1 FROM cases c WHERE c.request_id = r.id)" + where +
    " ORDER BY r.created_at DESC LIMIT " + (limit || 100);
  return (await pool.query(sql, params)).rows;
}

function setupRequestsWeb(app) {
  ensureReports().then(ensureRequests).catch(function (e) { console.error('requests table:', e.message); });

  app.get('/api/requests', async function (req, res) {
    try {
      var rows = await listRequests(req.query.q, 150);
      var total = (await pool.query(
        "SELECT COUNT(*)::int AS c FROM reports r WHERE r.chat_id=$1 AND NOT COALESCE(r.dismissed,false) AND r.text ~* $2 AND NOT (r.text ~* $3) AND NOT EXISTS (SELECT 1 FROM cases c WHERE c.request_id = r.id)",
        [process.env.CLIENTS_CHAT_ID, REQ_RE, NOT_REQ_RE])).rows[0].c;
      res.json({ ok: true, total: total, items: rows.map(function (r) { return { id: r.id, created_at: r.created_at, author: r.author, f: parseRequest(r.text) }; }) });
    } catch (e) { console.error(e); res.json({ ok: false, error: e.message }); }
  });

  app.post('/api/requests/dismiss', async function (req, res) {
    if (!requireManager(req, res)) return;
    try {
      if (req.body.older_days) {
        var r = await pool.query("UPDATE reports SET dismissed = true WHERE chat_id=$1 AND created_at < NOW() - ($2 || ' days')::interval AND text ~* $3 AND NOT EXISTS (SELECT 1 FROM cases c WHERE c.request_id = reports.id)",
          [process.env.CLIENTS_CHAT_ID, String(parseInt(req.body.older_days) || 30), REQ_RE]);
        return res.json({ ok: true, n: r.rowCount });
      }
      await pool.query('UPDATE reports SET dismissed = $1 WHERE id = $2', [req.body.undo ? false : true, parseInt(req.body.id)]);
      res.json({ ok: true });
    } catch (e) { console.error(e); res.json({ ok: false, error: e.message }); }
  });

  app.get('/requests', function (req, res) { res.send(requestsPage()); });

  // Google-форма → сюда (Apps Script). Бот публикует заявку в «Заявки по клиенту» с кнопкой «Распределить»
  app.post('/api/requests/incoming', async function (req, res) {
    var client, ownsLock = false, unlockError;
    try {
      var token = req.query.token || req.body.token;
      if (!process.env.REQUEST_TOKEN || token !== process.env.REQUEST_TOKEN) return res.status(403).json({ ok: false, error: 'bad token' });
      var CLIENTS = process.env.CLIENTS_CHAT_ID;
      var fields = Array.isArray(req.body.fields) ? req.body.fields : [];
      if (fields.length > 100) return res.status(400).json({ ok: false, error: 'Слишком много полей заявки.' });
      var lines = fields
        .filter(function (x) { return x && String(x.a || '').trim(); })
        .map(function (x) { return String(x.q || '').replace(/[\s:]+$/, '') + ': ' + String(x.a).trim(); });
      if (!lines.length) return res.json({ ok: false, error: 'empty' });
      var text = '📩 Новая форма заполнена:\n\n' + lines.join('\n');
      if (text.length > 64000) return res.status(413).json({ ok: false, error: 'Слишком длинная заявка.' });
      await ensureReports(); await ensureRequests();
      var explicitKey = String(req.get('Idempotency-Key') || req.body.submission_id || '').trim();
      if (explicitKey.length > 200) return res.status(400).json({ ok: false, error: 'Некорректный номер отправки.' });
      var key = require('node:crypto').createHash('sha256').update(JSON.stringify([CLIENTS, explicitKey || text])).digest('hex');
      client = await pool.connect();
      ownsLock = !!(await client.query('SELECT pg_try_advisory_lock(114,hashtext($1)) AS locked', [key])).rows[0].locked;
      if (!ownsLock) return res.status(409).json({ ok: false, retry: true, error: 'Эта заявка уже принимается. Повторите проверку результата.' });
      // Explicit submission IDs stay stable across retries. Legacy senders
      // without IDs deduplicate identical forms for one day, and always resume
      // an older row whose Telegram delivery has not yet succeeded.
      var row = (await client.query(
        "SELECT * FROM reports WHERE incoming_key=$1 AND ($2::boolean OR created_at>NOW()-INTERVAL '1 day' OR cardinality(msg_ids)=0) ORDER BY id DESC LIMIT 1",
        [key, !!explicitKey])).rows[0];
      if (row && explicitKey && row.text !== text) return res.status(409).json({ ok: false, error: 'Номер отправки уже использован для другой заявки.' });
      if (!row) row = (await client.query(
        "INSERT INTO reports (chat_id, first_id, msg_ids, text, author, created_at, incoming_key) VALUES ($1, -floor(random()*1e12)::bigint, '{}', $2, 'Google-форма', NOW(), $3) RETURNING *",
        [CLIENTS, text, key])).rows[0];
      if (Array.isArray(row.msg_ids) && row.msg_ids.length) return res.json({ ok: true, id: row.id });
      var bot = require('../bot/instance');
      var msg = await bot.telegram.sendMessage(CLIENTS, text.slice(0, 4000), {
        disable_web_page_preview: true,
        reply_markup: { inline_keyboard: [[{ text: '⚖️ Распределить', callback_data: 'rq:' + row.id }]] }
      });
      await client.query('UPDATE reports SET first_id=$1, msg_ids=$2 WHERE id=$3', [msg.message_id, [msg.message_id], row.id]);
      res.json({ ok: true, id: row.id });
    } catch (e) {
      console.error('incoming request:', e.code || 'delivery_failed');
      res.status(503).json({ ok: false, retry: true, error: 'Заявка сохранена, но доставка не подтверждена. Повторите ту же отправку.' });
    } finally {
      if (client) {
        if (ownsLock) { try { await client.query('SELECT pg_advisory_unlock(114,hashtext($1))', [key]); } catch (e) { unlockError = e; } }
        client.release(unlockError);
      }
    }
  });

}

function requestsClient() {
  var tg = window.Telegram && window.Telegram.WebApp;
  if (tg && tg.ready) { tg.ready(); tg.expand(); }
  var scheme = (tg && tg.colorScheme) || (window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = scheme;
  try { tg.setHeaderColor(scheme === 'dark' ? '#070B16' : '#E8EEF6'); tg.setBackgroundColor(scheme === 'dark' ? '#070B16' : '#E8EEF6'); } catch (e) {}
  function $(i) { return document.getElementById(i); }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function fmt(s) { var d = new Date(s); return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }) + (d.getFullYear() !== new Date().getFullYear() ? ' ' + d.getFullYear() : ''); }
  function haptic() { try { tg.HapticFeedback.selectionChanged(); } catch (e) {} }

  var seq = 0, timer = null;
  function load() {
    var my = ++seq;
    $('list').classList.add('loading');
    fetch('/api/requests?q=' + encodeURIComponent($('q').value.trim())).then(function (r) { return r.json(); }).then(function (d) {
      if (my !== seq) return;
      $('list').classList.remove('loading');
      $('count').textContent = d.ok ? d.total : '—';
      var box = $('list'); box.innerHTML = '';
      if (!d.ok) { box.appendChild(el('div', 'empty', d.error || 'Ошибка загрузки')); return; }
      if (!d.items.length) { box.appendChild(el('div', 'empty', $('q').value ? 'Ничего не найдено' : 'Все заявки распределены')); return; }
      d.items.forEach(function (it) {
        var f = it.f || {};
        var card = el('article', 'glass card');
        var top = el('div', 'ctop');
        top.appendChild(el('div', 'org', f.org || f.client || 'Без названия'));
        top.appendChild(el('div', 'date', fmt(it.created_at)));
        card.appendChild(top);
        var chips = el('div', 'chips');
        var rl = { 'МО': 'Подмосковье', 'МСК': 'Москва', 'СПб': 'Санкт-Петербург' };
        [f.kind, f.regions ? f.regions.split(' + ').map(function (x) { return rl[x] || x; }).join(' + ') : rl[f.region] || '', f.service,
          f.objects ? 'Объектов: ' + f.objects.length : ''].filter(Boolean).forEach(function (c) { chips.appendChild(el('span', 'chip' + (c === 'Табак' ? ' tob' : ''), c)); });
        if (f.priority) chips.appendChild(el('span', 'chip hot', 'Горящий'));
        card.appendChild(chips);
        var lines = [f.inn ? 'ИНН ' + f.inn : '', f.address || f.city || '', [f.client, f.phone].filter(Boolean).join(', ')].filter(Boolean);
        lines.forEach(function (l) { card.appendChild(el('div', 'line', l)); });
        var act = el('div', 'acts');
        var go = el('button', 'go', 'Распределить'); go.type = 'button';
        go.onclick = function () { haptic(); location.href = '/handoff?request_id=' + it.id; };
        var hide = el('button', 'hide', 'Скрыть'); hide.type = 'button';
        hide.onclick = function () {
          haptic(); card.classList.add('gone');
          fetch('/api/requests/dismiss', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: it.id }) })
            .then(function () { setTimeout(function () { card.remove(); $('count').textContent = Math.max(0, parseInt($('count').textContent) - 1); }, 250); });
        };
        act.appendChild(hide); act.appendChild(go);
        card.appendChild(act);
        box.appendChild(card);
      });
    });
  }
  $('q').oninput = function () { clearTimeout(timer); timer = setTimeout(load, 250); };
  var doneOrg = new URLSearchParams(location.search).get('done');
  if (doneOrg !== null) {
    var t = el('div', 'toast glass', '✅ ' + (doneOrg || 'Заявка') + ' — передано юристу');
    document.body.appendChild(t);
    setTimeout(function () { t.classList.add('out'); }, 2600);
    setTimeout(function () { t.remove(); }, 3100);
    history.replaceState(null, '', '/requests');
  }
  try { tg.BackButton.hide(); } catch (e) {}
  $('old').onclick = function () {
    var go = function () {
      fetch('/api/requests/dismiss', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ older_days: 30 }) })
        .then(function (r) { return r.json(); }).then(function (d) { load(); if (tg && tg.showAlert) tg.showAlert('Скрыто: ' + (d.n || 0)); });
    };
    if (tg && tg.showConfirm) tg.showConfirm('Скрыть все нераспределённые заявки старше 30 дней?', function (ok) { if (ok) go(); });
    else if (confirm('Скрыть все нераспределённые заявки старше 30 дней?')) go();
  };
  load();
}

function requestsPage() {
  var css = [
    ':root{--bg:#E8EEF6;--ink:#0E1A2B;--ink2:#5B6B82;--glass:rgba(255,255,255,.56);--glass2:rgba(255,255,255,.74);--edge:rgba(255,255,255,.85);--well:rgba(14,26,43,.06);--ok:#1FA971;--bad:#E5484D;--accent:#2F6BFF;--o1:#8EC5FF;--o2:#C3B2FF;--o3:#9CEBD3;--shadow:0 10px 30px rgba(30,52,90,.12),0 1px 2px rgba(30,52,90,.06)}',
    '[data-theme=dark]{--bg:#070B16;--ink:#EEF2F8;--ink2:#93A0B5;--glass:rgba(28,36,56,.48);--glass2:rgba(36,46,70,.66);--edge:rgba(255,255,255,.14);--well:rgba(255,255,255,.07);--ok:#2FB57C;--bad:#FF6369;--accent:#3E6EF2;--o1:#1D4ED8;--o2:#6D28D9;--o3:#0F766E;--shadow:0 12px 34px rgba(0,0,0,.45)}',
    '*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}html{background:var(--bg)}',
    'body{font:15px/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Segoe UI",Roboto,sans-serif;color:var(--ink);min-height:100vh;padding:0 14px 40px;letter-spacing:-.01em}',
    '.bg{position:fixed;inset:-20%;z-index:-1;pointer-events:none;filter:blur(60px);opacity:.75}[data-theme=dark] .bg{opacity:.42}',
    '.bg i{position:absolute;border-radius:50%}.bg i:nth-child(1){width:55%;height:45%;left:-5%;top:5%;background:var(--o1)}.bg i:nth-child(2){width:50%;height:45%;right:-5%;top:30%;background:var(--o2)}.bg i:nth-child(3){width:55%;height:40%;left:15%;bottom:0;background:var(--o3)}',
    '.glass{background:var(--glass);-webkit-backdrop-filter:blur(24px) saturate(180%);backdrop-filter:blur(24px) saturate(180%);border:1px solid var(--edge);box-shadow:var(--shadow);position:relative}',
    '.top{padding:18px 4px 12px;display:flex;align-items:flex-end;gap:12px}',
    'h1{font-size:28px;line-height:1.1;font-weight:700;letter-spacing:-.025em;flex:1}',
    '#count{font-size:15px;font-weight:700;color:#fff;background:var(--bad);border-radius:999px;padding:4px 11px;margin-bottom:3px}',
    '.bar{position:sticky;top:10px;z-index:5;display:flex;gap:8px;padding:6px;border-radius:999px;background:var(--glass2);margin-bottom:12px}',
    '#q{flex:1;border:0;background:transparent;font:inherit;font-size:15px;color:var(--ink);padding:9px 12px;outline:none}',
    '#q::placeholder{color:var(--ink2)}',
    '#old{border:0;border-radius:999px;background:var(--well);color:var(--ink2);font:inherit;font-size:13px;font-weight:600;padding:8px 12px;cursor:pointer;white-space:nowrap}',
    '.card{border-radius:20px;padding:14px 16px;margin-bottom:10px;transition:opacity .25s,transform .25s}',
    '.card.gone{opacity:0;transform:translateX(30px)}',
    '.ctop{display:flex;gap:10px;align-items:baseline}',
    '.org{flex:1;font-size:16.5px;font-weight:650;letter-spacing:-.015em;line-height:1.25}',
    '.date{font-size:12.5px;color:var(--ink2);white-space:nowrap}',
    '.chips{display:flex;flex-wrap:wrap;gap:5px;margin:8px 0 6px}',
    '.chip{font-size:12px;font-weight:600;padding:3px 9px;border-radius:8px;background:var(--well);color:var(--ink2)}',
    '.chip.hot{background:color-mix(in srgb,var(--bad) 16%,transparent);color:var(--bad)}',
    '.chip.tob{background:color-mix(in srgb,#B7791F 18%,transparent);color:#B7791F}',
    '.line{font-size:14px;color:var(--ink2);line-height:1.4}',
    '.acts{display:flex;gap:8px;margin-top:12px}',
    '.acts button{border:0;border-radius:12px;font:inherit;font-size:14.5px;font-weight:600;padding:11px 14px;cursor:pointer}',
    '.go{flex:1;background:var(--accent);color:#fff}.hide{background:var(--well);color:var(--ink2)}',
    '.empty{text-align:center;color:var(--ink2);padding:40px 0;font-size:15px}',
    '#list.loading{opacity:.5}',
    '.toast{position:fixed;left:14px;right:14px;bottom:max(16px,env(safe-area-inset-bottom));z-index:9;border-radius:16px;padding:13px 16px;font-size:14.5px;font-weight:600;background:var(--glass2);transition:opacity .4s,transform .4s}',
    '.toast.out{opacity:0;transform:translateY(10px)}',
    '@media (prefers-reduced-motion:reduce){*{transition:none!important}}'
  ].join('\n');
  return '<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">' +
    '<title>Нераспределённые заявки</title><script src="https://telegram.org/js/telegram-web-app.js"></script><script src="/auth.js"></script>' +
    '<style>' + css + '</style></head><body>' +
    '<div class="bg" aria-hidden="true"><i></i><i></i><i></i></div>' +
    '<header class="top"><h1>Нераспределённые</h1><span id="count">…</span></header>' +
    '<div class="bar glass"><input id="q" type="search" placeholder="Поиск: название, ИНН, телефон" autocomplete="off"><button id="old" type="button" title="Скрыть заявки старше 30 дней">Скрыть старые</button></div>' +
    '<main id="list"></main>' +
    '<script>(' + requestsClient.toString() + ')();</script></body></html>';
}


// ── Срок решения после подачи: Москва 15 рабочих дней, Подмосковье 10 ─────
// Нерабочие праздничные дни (производственный календарь РФ). Выходные сб/вс учитываются автоматически.
// Переносы 2027: постановление 17.09.2026 №1187, официальный источник:
// https://www.mintrans.gov.ru/eye/press-center/branch-news/9491
var HOLIDAYS = {
  2026: ['01-01', '01-02', '01-05', '01-06', '01-07', '01-08', '01-09', '02-23', '03-09', '05-01', '05-11', '06-12', '11-04', '12-31'],
  2027: ['01-01', '01-04', '01-05', '01-06', '01-07', '01-08', '02-22', '02-23', '03-08', '05-03', '05-10', '06-14', '11-04', '11-05', '12-31']
};
var WORKING_DAYS = { 2027: ['02-20'] };
var DEFAULT_HOLIDAYS = ['01-01', '01-02', '01-03', '01-04', '01-05', '01-06', '01-07', '01-08', '02-23', '03-08', '05-01', '05-09', '06-12', '11-04'];
function isWorkday(d) {
  var key = ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
  if ((WORKING_DAYS[d.getUTCFullYear()] || []).indexOf(key) !== -1) return true;
  var wd = d.getUTCDay();
  if (wd === 0 || wd === 6) return false;
  return (HOLIDAYS[d.getUTCFullYear()] || DEFAULT_HOLIDAYS).indexOf(key) === -1;
}
// date — 'YYYY-MM-DD'; срок считается со следующего дня после подачи
function addWorkdays(dateStr, n) {
  var d = new Date(dateStr + 'T00:00:00Z');
  var left = n;
  while (left > 0) { d.setUTCDate(d.getUTCDate() + 1); if (isWorkday(d)) left--; }
  return d.toISOString().slice(0, 10);
}
function workdaysBetween(fromStr, toStr) {
  var a = new Date(fromStr + 'T00:00:00Z'), b = new Date(toStr + 'T00:00:00Z'), n = 0;
  if (b <= a) return 0;
  while (a < b) { a.setUTCDate(a.getUTCDate() + 1); if (isWorkday(a)) n++; }
  return n;
}
function decisionDays(region) { return region === 'МО' ? 10 : 15; }
function mskToday() { return new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10); }
function mskHour() { return new Date(Date.now() + 3 * 3600 * 1000).getUTCHours(); }
function ruDate(s) { return s ? s.slice(8, 10) + '.' + s.slice(5, 7) + '.' + s.slice(0, 4) : ''; }
function ruShort(s) { return s ? s.slice(8, 10) + '.' + s.slice(5, 7) : ''; }
function storedDate(value) { return require('../calendar-date').calendarDate(value); }
function reminderRetryAt(when, workdaysOnly) {
  var local = new Date(when+3*3600000), day = local.toISOString().slice(0,10);
  if (workdaysOnly && !isWorkday(new Date(day+'T00:00:00Z'))) {
    do { local.setUTCDate(local.getUTCDate()+1); day = local.toISOString().slice(0,10); } while (!isWorkday(new Date(day+'T00:00:00Z')));
    return Date.parse(day+'T06:00:00Z');
  }
  return local.getUTCHours() < 9 ? Date.parse(day+'T06:00:00Z') : when;
}

let deadlinesReady;
function ensureDeadlines() {
  if (deadlinesReady) return deadlinesReady;
  deadlinesReady = pool.query(`
    ALTER TABLE cases ADD COLUMN IF NOT EXISTS submitted_on DATE;
    ALTER TABLE cases ADD COLUMN IF NOT EXISTS decision_due DATE;
    ALTER TABLE cases ADD COLUMN IF NOT EXISTS reminded_on DATE;
    ALTER TABLE cases ADD COLUMN IF NOT EXISTS decision_reminder_delivery JSONB NOT NULL DEFAULT '{}';
    CREATE TABLE IF NOT EXISTS case_reminders (
      id           SERIAL PRIMARY KEY,
      case_id      INT NOT NULL,
      remind_on    DATE NOT NULL,
      text         TEXT NOT NULL,
      created_by   BIGINT,
      created_name TEXT,
      sent_at      TIMESTAMPTZ,
      done         BOOLEAN DEFAULT false,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE case_reminders ADD COLUMN IF NOT EXISTS deadline DATE;
    ALTER TABLE case_reminders ADD COLUMN IF NOT EXISTS delivery JSONB NOT NULL DEFAULT '{}';
    ALTER TABLE case_reminders ADD COLUMN IF NOT EXISTS request_id UUID;
    ALTER TABLE case_reminders ADD COLUMN IF NOT EXISTS request_signature TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS case_reminders_request ON case_reminders(case_id,created_by,request_id) WHERE request_id IS NOT NULL;
  `).catch(function (error) { deadlinesReady = null; throw error; });
  return deadlinesReady;
}

// Напоминания юриста по клиенту: в 9:00 по Москве, только в личку (юристу клиента и тому, кто поставил)
async function sendCaseReminders(bot) {
  await ensureTables(); await ensureDeadlines();
  if (mskHour() < 9) return;
  var today = mskToday();
  var rows = (await pool.query(
    'SELECT r.*, c.org, c.inn, c.lawyer_tg_id, c.lawyer_name FROM case_reminders r JOIN cases c ON c.id = r.case_id ' +
    'WHERE r.done = false AND r.sent_at IS NULL AND r.remind_on <= $1::date ORDER BY r.remind_on, r.id', [today])).rows;
  for (var i = 0; i < rows.length; i++) {
    var client = await pool.connect(), ownsLock = false, unlockError;
    try {
      ownsLock = !!(await client.query('SELECT pg_try_advisory_lock(113,$1) AS locked', [rows[i].id])).rows[0].locked;
      if (!ownsLock) continue;
      var locked = (await client.query('SELECT * FROM case_reminders WHERE id=$1 AND done=false AND sent_at IS NULL', [rows[i].id])).rows[0];
      if (!locked) continue;
      var r = Object.assign({}, rows[i], locked);
      var due = storedDate(r.remind_on);
      const message = deadline => '⏰ <b>Напоминание</b>\n🏢 ' + esc(r.org) + (r.inn ? ' · ИНН ' + esc(r.inn) : '') + '\n\n' + esc(r.text) +
        '\n\n' + (deadline ? '<b>Выполнить до ' + ruDate(deadline) + '</b>' + (deadline < today ? ' · срок прошёл' : deadline === today ? ' · сегодня' : '') : 'Без срока выполнения') +
        '\n<i>Напоминание на ' + ruDate(due) + (r.created_name ? ' · ' + esc(r.created_name) : '') + '</i>';
      var kb = { inline_keyboard: [[
        { text: '📋 Открыть чек-лист', web_app: { url: process.env.WEBAPP_URL + '/checklist?case_id=' + r.case_id } },
        { text: '✅ Сделано', callback_data: 'rmd:' + r.id }
      ]] };
      var to = [...new Set([r.lawyer_tg_id, r.created_by].filter(value => /^[1-9]\d*$/.test(String(value))).map(String))];
      var receipts = Object.assign({}, r.delivery || {});
      var currentCase = null;
      let currentDeadline;
      var refreshAccess = async function () {
        currentCase = (await client.query('SELECT * FROM cases WHERE id=$1', [r.case_id])).rows[0];
        var checked = await require('./reminder-recipients').loadRecipientAccess(client, currentCase, [r.created_by], Date.now(), { reminderId: r.id });
        currentCase = checked.client;
        currentDeadline = storedDate(checked.reminderDeadline);
        var access = checked.access;
        access.next_at = reminderRetryAt(access.next_at,false);
        receipts._access = access;
        return access;
      };
      for (var j = 0; j < to.length; j++) {
        var current = (await client.query('SELECT done FROM case_reminders WHERE id=$1', [r.id])).rows[0];
        if (!current || current.done) break;
        try {
          const chat = to[j];
          var access = await refreshAccess();
          if (!access.checked || !access.allowed.includes(chat)) continue;
          await require('./reminder-delivery').deliverRecipient({
            key: 'case:'+r.id+':'+(r.created_at && r.created_at.toISOString ? r.created_at.toISOString() : r.created_at)+':'+chat,
            slot: chat, expectedChat: chat, window: due, delivery: receipts, now: Date.now(), nextRetryAt: when => reminderRetryAt(when,false),
            acknowledged: () => Number.isSafeInteger(Number(receipts[chat])) && Number(receipts[chat]) > 0,
            acknowledge: id => { receipts[chat] = id; },
            persist: () => client.query('UPDATE case_reminders SET delivery=$1 WHERE id=$2', [JSON.stringify(receipts), r.id]),
            beforeSend: async () => {
              var gate = await refreshAccess();
              return gate.checked && gate.allowed.includes(chat);
            },
            send: () => bot.telegram.sendMessage(chat, message(currentDeadline), { parse_mode: 'HTML', reply_markup: kb }),
          });
        } catch (e) { console.error('case reminder delivery failed', e.response && e.response.error_code || e.code || 'send_failed'); }
      }
      var finalAccess = await refreshAccess();
      var complete = finalAccess.checked && finalAccess.allowed.length > 0 && finalAccess.allowed.every(chat => Number(receipts[chat]) > 0);
      await client.query('UPDATE case_reminders SET delivery=$1, sent_at=CASE WHEN $2 THEN NOW() ELSE NULL END WHERE id=$3 AND done=false AND EXISTS (SELECT 1 FROM cases WHERE id=case_reminders.case_id AND lawyer_tg_id IS NOT DISTINCT FROM $4::bigint)', [JSON.stringify(receipts), complete, r.id, currentCase && currentCase.lawyer_tg_id]);
    } catch (e) {
      console.error('case reminder checkpoint failed', e.code || 'storage_failed');
    } finally {
      if (ownsLock) {
        try { await client.query('SELECT pg_advisory_unlock(113,$1)', [rows[i].id]); }
        catch (e) { unlockError = e; }
      }
      client.release(unlockError);
    }
  }
}

async function sendDecisionReminders(bot) {
  await ensureTables(); await ensureDeadlines();
  if (mskHour() < 9) return; // напоминаем с 9:00 по Москве
  var today = mskToday();
  if (!isWorkday(new Date(today + 'T00:00:00Z'))) return; // в выходные не тревожим
  var rows = (await pool.query(
    "SELECT * FROM cases WHERE decision_due IS NOT NULL AND decision_due <= $1::date " +
    "AND (reminded_on IS NULL OR reminded_on < $1::date) " +
    "AND COALESCE(data->>'_stage', '') IN ('Подано', 'Выездная проверка')", [today])).rows;
  for (var i = 0; i < rows.length; i++) {
    var client = await pool.connect(), ownsLock = false, unlockError;
    try {
      ownsLock = !!(await client.query('SELECT pg_try_advisory_lock(118,$1) AS locked', [rows[i].id])).rows[0].locked;
      if (!ownsLock) continue;
      var c = (await client.query("SELECT * FROM cases WHERE id=$1 AND decision_due <= $2::date AND (reminded_on IS NULL OR reminded_on < $2::date) AND COALESCE(data->>'_stage','') IN ('Подано','Выездная проверка')", [rows[i].id, today])).rows[0];
      if (!c) continue;
      var due = storedDate(c.decision_due);
      var sub = storedDate(c.submitted_on);
      var late = workdaysBetween(due, today);
      var when = late === 0 ? 'срок сегодня' : 'срок был ' + ruDate(due) + ', прошло ' + late + ' раб. ' + (late === 1 ? 'день' : late < 5 ? 'дня' : 'дней');
      var text = '⏰ <b>Проверить решение</b>\n🏢 ' + esc(c.org) + (c.inn ? ' · ИНН ' + esc(c.inn) : '') +
        '\n📤 Подано ' + ruDate(sub) + ' · ' + when + '\n⚖️ ' + esc(c.lawyer_name) + '\n#заявка' + c.id;
      var receipts = c.decision_reminder_delivery || {};
      if (receipts.due !== due) receipts = { due: due, group_required: !c.reminded_on && !!process.env.CLIENTS_CHAT_ID };
      var condition = " WHERE id=$2 AND decision_due=$3::date AND lawyer_tg_id IS NOT DISTINCT FROM $4::bigint AND COALESCE(data->>'_stage','') IN ('Подано','Выездная проверка')";
      var params = [c.id, due, c.lawyer_tg_id];
      var active = async function () {
        return !!(await client.query("SELECT id FROM cases WHERE id=$1 AND decision_due=$2::date AND lawyer_tg_id IS NOT DISTINCT FROM $3::bigint AND COALESCE(data->>'_stage','') IN ('Подано','Выездная проверка')", params)).rows.length;
      };
      var checkpoint = async function () {
        return (await client.query('UPDATE cases SET decision_reminder_delivery=$1::jsonb' + condition, [JSON.stringify(receipts)].concat(params))).rowCount > 0;
      };
      var lawyer = String(c.lawyer_tg_id || '');
      var refreshAccess = async function () {
        var currentCase = (await client.query("SELECT * FROM cases WHERE id=$1 AND decision_due=$2::date AND lawyer_tg_id IS NOT DISTINCT FROM $3::bigint AND COALESCE(data->>'_stage','') IN ('Подано','Выездная проверка')", params)).rows[0];
        if (!currentCase) return null;
        var checked = await require('./reminder-recipients').loadRecipientAccess(client, currentCase, [], Date.now());
        var access = checked.access;
        access.next_at = reminderRetryAt(access.next_at,true);
        receipts._access = access;
        if (!checked.client || String(checked.client.lawyer_tg_id) !== lawyer || storedDate(checked.client.decision_due) !== due || !['Подано','Выездная проверка'].includes(checked.client.data && checked.client.data._stage)) return null;
        return access;
      };
      var access = await refreshAccess();
      if (!access) continue;
      if (!(receipts.dm && receipts.dm.on === today && receipts.dm.chat === lawyer && receipts.dm.message_id > 0)) {
        if (!await active()) continue;
        try {
          if (access.checked && access.allowed.includes(lawyer)) {
            await require('./reminder-delivery').deliverRecipient({
              key: 'decision:'+c.id+':'+due+':'+today+':dm:'+lawyer, slot: 'dm:'+lawyer, expectedChat: lawyer, window: today, delivery: receipts, now: Date.now(), nextRetryAt: when => reminderRetryAt(when,true),
              acknowledged: () => receipts.dm && receipts.dm.on === today && receipts.dm.chat === lawyer && receipts.dm.message_id > 0,
              acknowledge: id => { receipts.dm = { on: today, chat: lawyer, message_id: id }; }, persist: checkpoint,
              beforeSend: async () => { var gate = await refreshAccess(); return gate && gate.checked && gate.allowed.includes(lawyer); },
              send: () => bot.telegram.sendMessage(c.lawyer_tg_id, text + '\n\nКогда решение будет — поставьте этап «Решение получено».', {
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: [[{ text: '📋 Открыть чек-лист', web_app: { url: process.env.WEBAPP_URL + '/checklist?case_id=' + c.id } }]] }
              }),
            });
          } else await checkpoint();
        } catch (e) { console.error('reminder DM:', e.message); }
      }
      if (receipts.group_required && !receipts.group) {
        if (!await active()) continue;
        try {
          const group = String(process.env.CLIENTS_CHAT_ID);
          access = await refreshAccess();
          if (!access) continue;
          const notice = text + (access.checked && access.allowed.includes(lawyer) ? '' : '\n\n⚠️ Личный получатель недоступен. Проверьте назначенного юриста и его доступ.');
          await require('./reminder-delivery').deliverRecipient({
            key: 'decision:'+c.id+':'+due+':group:'+group, slot: 'group:'+group, expectedChat: group, window: due, delivery: receipts, now: Date.now(), nextRetryAt: when => reminderRetryAt(when,true),
            acknowledged: () => receipts.group && receipts.group.message_id > 0,
            acknowledge: id => { receipts.group = { chat: group, message_id: id }; }, persist: checkpoint,
            beforeSend: active,
            send: () => bot.telegram.sendMessage(group, notice, { parse_mode: 'HTML' }),
          });
        } catch (e) { console.error('reminder chat:', e.message); }
      }
      access = await refreshAccess();
      if (!access) continue;
      await checkpoint();
      if (access.checked && access.allowed.includes(lawyer) && receipts.dm && receipts.dm.on === today && receipts.dm.chat === lawyer && receipts.dm.message_id > 0 && (!receipts.group_required || receipts.group && receipts.group.message_id > 0)) {
        await client.query('UPDATE cases SET reminded_on=$1::date' + condition, [today].concat(params));
      }
    } catch (e) { console.error('decision reminder checkpoint:', e.message); }
    finally {
      if (ownsLock) { try { await client.query('SELECT pg_advisory_unlock(118,$1)', [rows[i].id]); } catch (e) { unlockError = e; } }
      client.release(unlockError);
    }
  }
}

function startDecisionReminders(bot, monitor) {
  ensureTables().then(ensureDeadlines).catch(function (e) { console.error('deadline columns:', e.message); });
  async function tick() {
    const finish = monitor?.begin('reminders');
    let ok = true;
    try { await sendCaseReminders(bot); } catch (e) { ok = false; console.error('case reminders:', e.message); }
    try { await sendDecisionReminders(bot); } catch (e) { ok = false; console.error('decision reminders:', e.message); }
    finish?.(ok);
  }
  setTimeout(tick, 60 * 1000);
  setInterval(tick, 10 * 60 * 1000);
}


// ── Версия для печати: чистый документ A4 ─────────────────────────────
function printPage(c, L) {
  var D = c.data || {};
  function visible(it) {
    if (!it.when) return true;
    return Object.keys(it.when).every(function (key) {
      if (key === 'svc') return c.service === it.when.svc;
      return (D[key] === undefined && !it.strict) || D[key] === it.when[key];
    });
  }
  function resolved(it) {
    var v = D[it.id];
    if (it.t === 'k' || it.t === 'flag') return !!(v && v.s);
    if (it.t === 'docs') return !!(v && v.m && it.o.every(function (x) { return v.m[x]; }));
    return v !== undefined && v !== '' && v !== null;
  }
  var BOX = '<span class="box"></span>';
  function mark(it) {
    var v = D[it.id];
    if (it.t === 'k') {
      if (!v || !v.s) return { m: BOX, c: '' };
      if (v.s === 'ok') return { m: '<span class="ok">✓ Ок</span>', c: '' };
      if (v.s === 'na') return { m: '<span class="na">Н/П</span>', c: '' };
      return { m: '<span class="bad">✗ Проблема</span>', c: esc(v.c || ''), bad: true };
    }
    if (it.t === 'flag') {
      if (!v || !v.s) return { m: BOX, c: '' };
      if (v.s === 'no') return { m: '<span class="ok">Нет</span>', c: '' };
      return { m: '<span class="bad">✗ Есть</span>', c: esc(v.c || ''), bad: true };
    }
    if (it.t === 'r' || it.t === 'p') return { m: v ? '<b>' + esc(v) + '</b>' : '<span class="choices">' + it.o.map(function (o) { return '<span>' + BOX + ' ' + esc(o) + '</span>'; }).join('') + '</span>', c: '' };
    if (it.t === 'f' || it.t === 'd') return { m: v ? '<b>' + esc(v) + '</b>' : '<span class="line"></span>', c: '' };
    return { m: '', c: '' };
  }

  var total = 0, done = 0, probs = [];
  function count(it) {
    if (!visible(it)) return;
    total++; if (resolved(it)) done++;
    var v = D[it.id];
    if ((it.t === 'k' && v && v.s === 'bad') || (it.t === 'flag' && v && v.s === 'yes')) probs.push({ l: it.l, c: v.c, flag: it.t === 'flag' });
    if (it.t === 'docs' && v) {
      var miss = it.o.filter(function (x) { return v.m && v.m[x] === 'bad'; }).concat(String(v.other || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean));
      if (miss.length) probs.push({ l: 'Не хватает документов', c: miss.join(', ') + (v.reqAt ? ' (запрошено ' + v.reqAt + ')' : '') });
    }
  }
  L.passport.forEach(count);
  L.sections.forEach(function (s) { s.i.forEach(count); });

  // Шапка
  var contacts = (Array.isArray(c.contacts) && c.contacts.length ? c.contacts : [{ name: c.client, phone: c.phone }])
    .map(function (x) { return [x.name, x.phone, x.tg ? (String(x.tg).charAt(0) === '@' ? x.tg : '@' + x.tg) : ''].filter(Boolean).map(esc).join(', '); })
    .filter(Boolean).join('<br>');
  var meta = [
    ['ИНН', c.inn ? esc(c.inn) : ''],
    ['Адрес', esc(c.address || '')],
    ['Объект', esc([c.kind, ({ 'МО': 'Подмосковье', 'МСК': 'Москва', 'СПб': 'Санкт-Петербург' }[c.region] || c.region), c.service].filter(Boolean).join(' · '))],
    ['Клиент', contacts],
    ['Юрист', esc(c.lawyer_name || '')],
    ['Этап', esc(D._stage || 'Сбор документов')],
    ['Подано', D._submittedOn ? ruDate(D._submittedOn) + (D._decisionDue ? ' &nbsp;·&nbsp; решение ожидается до <b>' + ruDate(D._decisionDue) + '</b>' : '') : '']
  ].filter(function (x) { return x[1]; })
    .map(function (x) { return '<tr><th>' + x[0] + '</th><td>' + x[1] + '</td></tr>'; }).join('');

  var probsHtml = probs.length ? '<section class="probs"><h2>Требует внимания (' + probs.length + ')</h2><ul>' +
    probs.map(function (p) { return '<li>' + (p.flag ? '<b>Красный флаг:</b> ' : '') + '<b>' + esc(p.l) + '</b>' + (p.c ? ' — ' + esc(p.c) : '') + '</li>'; }).join('') + '</ul></section>' : '';

  var passport = L.passport.filter(visible).map(function (it) {
    var m = mark(it); return '<tr><td class="lbl">' + esc(it.l) + '</td><td>' + m.m + '</td></tr>';
  }).join('');

  var n = 0;
  var sections = L.sections.map(function (s) {
    var items = s.i.filter(visible);
    if (!items.length) return '';
    var rows = items.map(function (it) {
      if (it.t === 'docs') {
        var v = D[it.id] || {}, mm = v.m || {};
        var dr = it.o.map(function (doc) {
          n++;
          var st = mm[doc] === 'ok' ? '<span class="ok">✓ Есть</span>' : mm[doc] === 'bad' ? '<span class="bad">✗ Нет</span>' : BOX;
          return '<tr class="' + (mm[doc] === 'bad' ? 'isbad' : '') + '"><td class="n">' + n + '</td><td>' + esc(doc) + '</td><td class="m">' + st + '</td><td></td></tr>';
        }).join('');
        var other = String(v.other || '').trim();
        if (other) { n++; dr += '<tr class="isbad"><td class="n">' + n + '</td><td>Ещё не хватает: ' + esc(other) + '</td><td class="m"><span class="bad">✗ Нет</span></td><td>' + (v.reqAt ? 'запрошено ' + esc(v.reqAt) : '') + '</td></tr>'; }
        return dr;
      }
      n++;
      var v = D[it.id];
      if (it.t === 'r' || it.t === 'f' || it.t === 'd') {
        // Значение или варианты — на обе правые колонки
        var val;
        if (it.t === 'r') val = v ? '<b>' + esc(v) + '</b>' : '<span class="choices">' + it.o.map(function (o) { return '<span>' + BOX + ' ' + esc(o) + '</span>'; }).join('') + '</span>';
        else val = v ? '<b>' + esc(v) + '</b>' : '<span class="line wide"></span>';
        return '<tr><td class="n">' + n + '</td><td>' + esc(it.l) + '</td><td colspan="2">' + val + '</td></tr>';
      }
      var m = mark(it);
      return '<tr class="' + (m.bad ? 'isbad' : '') + '"><td class="n">' + n + '</td><td>' + esc(it.l) + '</td><td class="m">' + m.m + '</td><td>' + m.c + '</td></tr>';
    }).join('');
    return '<section class="sec' + (s.red ? ' red' : '') + '"><h2>' + esc(s.t) + '</h2><table class="grid"><colgroup><col class="cn"><col><col class="cm"><col class="cc"></colgroup>' +
      '<thead><tr><th>№</th><th>Пункт</th><th>Отметка</th><th>Комментарий</th></tr></thead><tbody>' + rows + '</tbody></table></section>';
  }).join('');

  var comment = D._comment ? '<section class="sec"><h2>Комментарий юриста</h2><div class="note">' + esc(D._comment).replace(/\n/g, '<br>') + '</div></section>' : '';
  var printed = ruDate(mskToday());

  var css = [
    '@page{size:A4;margin:14mm 13mm 16mm}',
    '*{box-sizing:border-box;margin:0;padding:0}',
    'body{font:10pt/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#111;background:#f2f3f5}',
    '.sheet{max-width:210mm;margin:0 auto;background:#fff;padding:14mm 13mm;min-height:297mm}',
    '.bar{position:sticky;top:0;z-index:5;display:flex;gap:10px;align-items:center;justify-content:center;padding:10px;background:#f2f3f5}',
    '.bar button{font:inherit;font-size:15px;font-weight:600;border:0;border-radius:10px;padding:11px 20px;background:#2F6BFF;color:#fff;cursor:pointer}',
    '.bar span{font-size:13px;color:#555}',
    '.kicker{font-size:9pt;color:#666;text-transform:none;letter-spacing:0}',
    'h1{font-size:18pt;line-height:1.15;margin:2px 0 8px;letter-spacing:-.01em}',
    '.meta{border-collapse:collapse;width:100%;margin-bottom:8px}',
    '.meta th{width:26mm;text-align:left;font-weight:600;color:#555;padding:2px 8px 2px 0;vertical-align:top}',
    '.meta td{padding:2px 0;vertical-align:top}',
    '.sum{display:flex;gap:16px;align-items:center;border-top:1.5pt solid #111;border-bottom:.5pt solid #bbb;padding:5px 0;margin:6px 0 10px;font-weight:600}',
    '.sum .p{color:#c62828}',
    '.probs{border:1.2pt solid #c62828;border-radius:4px;padding:6px 10px;margin-bottom:10px;break-inside:avoid}',
    '.probs h2{font-size:10.5pt;color:#c62828;margin-bottom:3px}',
    '.probs ul{padding-left:16px}.probs li{margin:1px 0}',
    'h2{font-size:11pt;margin:0 0 4px}',
    '.sec{margin-top:8px;break-inside:avoid-page}',
    '.sec.red h2{color:#c62828}',
    '.kv{border-collapse:collapse;width:100%}.kv td{border-bottom:.5pt solid #ddd;padding:3px 4px}.kv td.lbl{width:45%;color:#333}',
    '.grid{border-collapse:collapse;width:100%;table-layout:fixed}',
    '.grid col.cn{width:7mm}.grid col.cm{width:30mm}.grid col.cc{width:52mm}',
    '.grid th{font-size:8.5pt;font-weight:600;color:#666;text-align:left;border-bottom:1pt solid #111;padding:2px 4px}',
    '.grid td{border-bottom:.5pt solid #ddd;padding:2.5px 4px;vertical-align:top;word-wrap:break-word}',
    '.grid td.n{color:#888;font-size:8.5pt}',
    '.grid tr{break-inside:avoid}',
    '.grid tr.isbad td{background:#fdecec}',
    '.ok{color:#1b7f4b;font-weight:600}.bad{color:#c62828;font-weight:700}.na{color:#777}',
    '.box{display:inline-block;width:9pt;height:9pt;border:.8pt solid #444;vertical-align:-1pt}',
    '.opts{color:#888;font-size:8.5pt}',
    '.line{display:inline-block;width:40mm;border-bottom:.6pt solid #444;height:10pt}',
    '.line.wide{width:70mm}',
    '.choices{display:flex;flex-wrap:wrap;gap:2px 12px}.choices span{white-space:nowrap}',
    '.note{border:.5pt solid #ccc;border-radius:3px;padding:6px 8px;min-height:14mm}',
    '.sign{display:flex;gap:18mm;margin-top:14mm;font-size:10pt}',
    '.sign div{flex:1;border-top:.6pt solid #444;padding-top:3px;color:#555}',
    '.foot{margin-top:8mm;font-size:8pt;color:#888;display:flex;justify-content:space-between}',
    '@media print{body{background:#fff}.bar{display:none}.sheet{padding:0;min-height:0;max-width:none}}',
    '@media screen and (max-width:700px){.sheet{padding:16px 14px}}'
  ].join('\n');

  return '<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Чек-лист — ' + esc(c.org) + '</title><style>' + css + '</style></head><body>' +
    '<div class="bar"><button type="button" onclick="window.print()">Печать / Сохранить PDF</button><a href="?case_id=' + c.id + '&print=1' + (c._sigqs || '') + '" style="color:#2F6BFF">Компактная версия (1 лист)</a></div>' +
    '<main class="sheet">' +
    '<div class="kicker">Чек-лист юриста · ' + esc(L.title) + '</div>' +
    '<h1>' + esc(c.org) + '</h1>' +
    '<table class="meta">' + meta + '</table>' +
    '<div class="sum"><span>Заполнено ' + done + ' из ' + total + '</span>' + (probs.length ? '<span class="p">Проблем: ' + probs.length + '</span>' : '<span>Проблем нет</span>') + '</div>' +
    probsHtml +
    '<section class="sec"><h2>Паспорт объекта</h2><table class="kv">' + passport + '</table></section>' +
    sections + comment +
    '<div class="sign"><div>Юрист: ' + esc(c.lawyer_name || '') + '</div><div>Подпись</div><div>Дата</div></div>' +
    '<div class="foot"><span>#заявка' + c.id + '</span><span>Сформировано ' + printed + '</span></div>' +
    '</main>' +
    '<script>setTimeout(function(){try{window.print()}catch(e){}},600);</script>' +
    '</body></html>';
}


// ── Компактная версия для печати: всё на одном листе A4 ────────────────
function printCompact(c, L) {
  var D = c.data || {};
  function visible(it) {
    if (!it.when) return true;
    return Object.keys(it.when).every(function (key) {
      if (key === 'svc') return c.service === it.when.svc;
      return (D[key] === undefined && !it.strict) || D[key] === it.when[key];
    });
  }
  function resolved(it) {
    var v = D[it.id];
    if (it.t === 'k' || it.t === 'flag') return !!(v && v.s);
    if (it.t === 'docs') return !!(v && v.m && it.o.every(function (x) { return v.m[x]; }));
    return v !== undefined && v !== '' && v !== null;
  }
  var OK = '<i class="s ok">✓</i>', BAD = '<i class="s bad">✗</i>', NA = '<i class="s na">–</i>', BOX = '<i class="s box"></i>';
  var total = 0, done = 0, probs = [];

  function line(it) {
    var v = D[it.id];
    total++; if (resolved(it)) done++;
    if (it.t === 'k') {
      if (!v || !v.s) return '<li>' + BOX + esc(it.l) + '</li>';
      if (v.s === 'ok') return '<li>' + OK + esc(it.l) + '</li>';
      if (v.s === 'na') return '<li class="dim">' + NA + esc(it.l) + '</li>';
      probs.push({ l: it.l, c: v.c });
      return '<li class="pb">' + BAD + '<b>' + esc(it.l) + '</b>' + (v.c ? ' — ' + esc(v.c) : '') + '</li>';
    }
    if (it.t === 'flag') {
      if (!v || !v.s) return '<li>' + BOX + esc(it.l) + '</li>';
      if (v.s === 'no') return '<li>' + OK + esc(it.l) + ': нет</li>';
      probs.push({ l: it.l, c: v.c, flag: true });
      return '<li class="pb">' + BAD + '<b>' + esc(it.l) + ': ЕСТЬ</b>' + (v.c ? ' — ' + esc(v.c) : '') + '</li>';
    }
    if (it.t === 'r') {
      if (v) return '<li>' + OK + esc(it.l) + ': <b>' + esc(v) + '</b></li>';
      return '<li>' + BOX + esc(it.l) + ': <span class="opt">' + it.o.map(esc).join(' / ') + '</span></li>';
    }
    if (it.t === 'f' || it.t === 'd') {
      if (v) return '<li>' + OK + esc(it.l) + ': <b>' + esc(v) + '</b></li>';
      return '<li>' + BOX + esc(it.l) + ': <span class="ln"></span></li>';
    }
    if (it.t === 'docs') {
      var mm = (v && v.m) || {};
      var miss = [];
      var out = it.o.map(function (doc) {
        if (mm[doc] === 'ok') return '<li>' + OK + esc(doc) + '</li>';
        if (mm[doc] === 'bad') { miss.push(doc); return '<li class="pb">' + BAD + '<b>' + esc(doc) + '</b> — нет</li>'; }
        return '<li>' + BOX + esc(doc) + '</li>';
      }).join('');
      var other = String((v && v.other) || '').trim();
      if (other) { miss = miss.concat(other.split(',').map(function (x) { return x.trim(); }).filter(Boolean)); out += '<li class="pb">' + BAD + '<b>Ещё нет:</b> ' + esc(other) + '</li>'; }
      if (miss.length) probs.push({ l: 'Не хватает документов', c: miss.join(', ') + (v.reqAt ? ' (запрошено ' + v.reqAt + ')' : '') });
      return out;
    }
    return '';
  }

  // Паспорт — одной строкой
  var pass = L.passport.filter(visible).map(function (it) {
    total++; if (resolved(it)) done++;
    var v = D[it.id];
    return v ? esc(it.l) + ': <b>' + esc(v) + '</b>' : esc(it.l) + ': ☐ ' + it.o.map(esc).join(' / ');
  }).join(' &nbsp;·&nbsp; ');

  var secs = L.sections.map(function (s) {
    var items = s.i.filter(visible);
    if (!items.length) return '';
    return '<section' + (s.red ? ' class="red"' : '') + '><h3>' + esc(s.t) + '</h3><ul>' + items.map(line).join('') + '</ul></section>';
  }).join('');

  var contacts = (Array.isArray(c.contacts) && c.contacts.length ? c.contacts : [{ name: c.client, phone: c.phone }])
    .map(function (x) { return [x.name, x.phone, x.tg ? (String(x.tg).charAt(0) === '@' ? x.tg : '@' + x.tg) : ''].filter(Boolean).map(esc).join(', '); })
    .filter(Boolean).join('; ');
  var meta = [
    ['ИНН', esc(c.inn || '—')],
    ['Объект', esc([c.kind, ({ 'МО': 'Подмосковье', 'МСК': 'Москва', 'СПб': 'Санкт-Петербург' }[c.region] || c.region), c.service].filter(Boolean).join(' · '))],
    ['Адрес', esc(c.address || '—')],
    ['Юрист', esc(c.lawyer_name || '')],
    ['Клиент', contacts || '—'],
    ['Этап', esc(D._stage || 'Сбор документов') + (D._submittedOn ? ' · подано ' + ruDate(D._submittedOn) + (D._decisionDue ? ', решение до <b>' + ruDate(D._decisionDue) + '</b>' : '') : '')]
  ].map(function (x) { return '<div><span>' + x[0] + '</span>' + x[1] + '</div>'; }).join('');

  var probsHtml = probs.length
    ? '<div class="probs"><b>Требует внимания:</b> ' + probs.map(function (p) { return (p.flag ? '🚩 ' : '') + '<b>' + esc(p.l) + '</b>' + (p.c ? ' (' + esc(p.c) + ')' : ''); }).join('; ') + '</div>'
    : '<div class="probs okb">Проблем не выявлено</div>';

  var css = [
    '@page{size:A4;margin:9mm 10mm}',
    '*{box-sizing:border-box;margin:0;padding:0}',
    'body{font:7.9pt/1.28 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#111;background:#f2f3f5}',
    '.sheet{width:190mm;max-width:100%;margin:0 auto;background:#fff;padding:8mm}',
    '.bar{position:sticky;top:0;z-index:5;display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center;justify-content:center;padding:10px;background:#f2f3f5;font:14px -apple-system,sans-serif}',
    '.bar button{font:inherit;font-weight:600;border:0;border-radius:10px;padding:10px 18px;background:#2F6BFF;color:#fff;cursor:pointer}',
    '.bar a{color:#2F6BFF}',
    '.top{display:flex;justify-content:space-between;align-items:baseline;gap:10px;border-bottom:1.4pt solid #111;padding-bottom:3px;margin-bottom:4px}',
    'h1{font-size:13.5pt;letter-spacing:-.01em;line-height:1.1}',
    '.kick{font-size:7.5pt;color:#555;text-align:right}',
    '.meta{display:grid;grid-template-columns:1fr 1fr;gap:1px 14px;margin-bottom:4px}',
    '.meta div span{display:inline-block;width:12mm;color:#666;font-weight:600}',
    '.sum{display:flex;gap:12px;font-weight:700;font-size:8.2pt;margin:3px 0}',
    '.sum .p{color:#c62828}',
    '.probs{border:1pt solid #c62828;border-radius:3px;padding:3px 6px;margin:0 1px 4px 0}',
    '.probs.okb{border-color:#1b7f4b;color:#1b7f4b;font-weight:600}',
    '.pass{border-bottom:.5pt solid #bbb;padding:2px 0 3px;margin-bottom:4px}',
    '.pass > span{color:#666;font-weight:600;margin-right:4px}',
    '.cols{column-count:2;column-gap:7mm}',
    'section{break-inside:avoid;margin:0 0 4px}',
    'h3{font-size:8.2pt;margin:0 0 1px;border-bottom:.5pt solid #bbb;padding-bottom:1px}',
    'section.red h3{color:#c62828}',
    'ul{list-style:none}',
    'li{padding:.6px 0 .6px 12px;position:relative}',
    'li .s{position:absolute;left:0;top:.6px;font-style:normal;width:9px;text-align:center;font-weight:700}',
    '.s.ok{color:#1b7f4b}.s.bad{color:#c62828}.s.na{color:#999}',
    '.s.box{display:inline-block;width:7pt;height:7pt;border:.7pt solid #444;top:2px}',
    'li.dim{color:#888}',
    'li.pb{color:#a11}',
    '.opt{color:#777}',
    '.ln{display:inline-block;width:28mm;border-bottom:.5pt solid #555;height:8pt;vertical-align:bottom}',
    '.cm{border:.5pt solid #bbb;border-radius:3px;padding:3px 6px;margin-top:3px}',
    '.sign{display:flex;gap:10mm;margin-top:7mm}',
    '.sign div{flex:1;border-top:.5pt solid #444;padding-top:1px;color:#555;font-size:7.5pt}',
    '.foot{display:flex;justify-content:space-between;color:#999;font-size:6.8pt;margin-top:3mm}',
    '@media print{body{background:#fff}.bar{display:none}.sheet{padding:0;width:auto}}'
  ].join('\n');

  return '<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Чек-лист — ' + esc(c.org) + '</title><style>' + css + '</style></head><body>' +
    '<div class="bar"><button type="button" onclick="window.print()">Печать / Сохранить PDF</button>' +
    '<a href="?case_id=' + c.id + '&print=full' + (c._sigqs || '') + '">Подробная версия (2–3 листа)</a></div>' +
    '<main class="sheet">' +
    '<div class="top"><h1>' + esc(c.org) + '</h1><div class="kick">Чек-лист юриста<br>' + esc(L.title) + '</div></div>' +
    '<div class="meta">' + meta + '</div>' +
    '<div class="sum"><span>Заполнено ' + done + ' из ' + total + '</span>' + (probs.length ? '<span class="p">Проблем: ' + probs.length + '</span>' : '') + '</div>' +
    probsHtml +
    '<div class="pass"><span>Паспорт:</span>' + pass + '</div>' +
    '<div class="cols">' + secs +
    (D._comment ? '<section><h3>Комментарий юриста</h3><div class="cm">' + esc(D._comment).replace(/\n/g, '<br>') + '</div></section>' : '') +
    '</div>' +
    '<div class="sign"><div>Юрист: ' + esc(c.lawyer_name || '') + '</div><div>Подпись</div><div>Дата</div></div>' +
    '<div class="foot"><span>#заявка' + c.id + '</span><span>✓ ок · ✗ проблема · – не применимо · ☐ не заполнено</span><span>Сформировано ' + ruDate(mskToday()) + '</span></div>' +
    '</main><script>setTimeout(function(){try{window.print()}catch(e){}},600);</script></body></html>';
}


// Загрузочная страница чек-листа: берёт подпись Telegram и запрашивает сам чек-лист
function checklistBoot(caseId) {
  return require('./checklist-boot').page(caseId);
}

function setupHandoff(app, monitor) {
  ensureTables().catch(function (e) { console.error('handoff tables error:', e.message); });
  const bot = require('../bot/instance');
  startDecisionReminders(bot, monitor);
  const WEBAPP_URL = process.env.WEBAPP_URL;
  let folderService;
  function getFolder() {
    return folderService ||= require('./case-folder').createFolder({pool, telegram:bot.telegram, webappUrl:WEBAPP_URL});
  }
  let sharing;
  function getSharing() {
    return sharing ||= require('./checklist-sharing').createSharing({pool, telegram:bot.telegram, counts:checklistCounts, webappUrl:WEBAPP_URL});
  }
  let checklistSetup;
  function getChecklistSetup() {
    if (!checklistSetup) checklistSetup = require('./checklist-setup').createChecklistSetupService({ pool, counts: checklistCounts });
    return checklistSetup;
  }
  let checklistClientActions;
  function getChecklistClientActions() {
    if (!checklistClientActions) checklistClientActions = require('./checklist-client-actions').createChecklistClientActions({ pool });
    return checklistClientActions;
  }
  const caseDocumentsService=require('./handoff-case-documents').setupHandoffCaseDocuments(app,{pool,ready:ensureTables});
  const rework = require('./case-rework').createCaseReworkService({pool,ready:ensureTables,telegram:bot.telegram,webappUrl:WEBAPP_URL});
  require('./handoff-case-package').setupCasePackage(app,{pool,ready:ensureTables,documents:caseDocumentsService});
  const packetService = require('./handoff-packet').setupHandoffPacket(app,{caseDocumentsService});
  require('./handoff-manual').setupHandoffManual(app,{pool,ready:ensureTables});
  require('./handoff-manual-materials').setupHandoffManualMaterials(app,{pool,ready:ensureTables});
  let submitV2;
  async function notifyCaseCreator(snapshot, message) {
    for(let attempt=0;attempt<2;attempt++){
      const wanted=String(snapshot?.created_by||'');
      if(!/^[1-9]\d*$/.test(wanted))return false;
      const checked=await require('./reminder-recipients').loadRecipientAccess(pool,snapshot,[wanted]);
      if(!checked.access.checked||!checked.client)return false;
      const current=checked.client;
      if(String(current.created_by||'')!==wanted){snapshot=current;continue;}
      if(wanted===String(current.lawyer_tg_id)||!checked.access.allowed.includes(wanted))return false;
      await bot.telegram.sendMessage(wanted,message,{parse_mode:'HTML'});return true;
    }
    return false;
  }

  // Данные для предзаполнения формы
  app.get('/api/handoff/prefill', async function (req, res) {
    try {
      var orderId = parseInt(req.query.order_id) || 0;
      var manager = canManageCases(req.staff, req.tgUser.id);
      var selectedCase=null,caseProfile=null,caseReport=null;
      if(req.query.case_id!=null&&req.query.case_id!==''){
        if(!/^[1-9]\d*$/.test(String(req.query.case_id))||!Number.isSafeInteger(Number(req.query.case_id))||Number(req.query.case_id)>2147483647)return res.status(400).json({ok:false,error:'Некорректный номер клиента.'});
        const record=(await pool.query('SELECT to_jsonb(c) AS access_case,s.tg_id,s.role,s.approved FROM cases c LEFT JOIN staff s ON s.tg_id=$2 WHERE c.id=$1',[Number(req.query.case_id),req.tgUser.id])).rows[0];
        selectedCase=record?.access_case;
        if(!canAccessCase(record,req.tgUser.id,selectedCase)||orderId&&Number(selectedCase.order_id)!==orderId)return res.status(403).json({ok:false,code:'CASE_FORBIDDEN',error:'Этот клиент недоступен вашему аккаунту.'});
        manager=canManageCases(record,req.tgUser.id);orderId=Number(selectedCase.order_id)||0;
        const checkpoint=selectedCase.data?._handoff,body=checkpoint?.body;
        if(checkpoint?.version===2&&body&&(body.order_id==null?selectedCase.order_id==null:selectedCase.order_id!=null&&/^[1-9]\d*$/.test(String(body.order_id))&&Number(body.order_id)===Number(selectedCase.order_id))&&['a','r'].includes(body.report_src)&&/^[1-9]\d*$/.test(String(body.report_id))&&Number.isSafeInteger(Number(body.report_id))&&Number(body.report_id)>0)
          caseReport={src:body.report_src,id:Number(body.report_id),text:selectedCase.audit_text||'',order_id:selectedCase.order_id||null};
        const confirmedProfile=require('./handoff-case-profile').savedCaseProfile(selectedCase);
        if(confirmedProfile)caseProfile={id:orderId||null,...confirmedProfile};
      }else if (!manager) {
        var ownedCase = orderId && (await pool.query('SELECT * FROM cases WHERE order_id=$1 AND lawyer_tg_id=$2 ORDER BY id DESC LIMIT 1', [orderId, req.tgUser.id])).rows[0];
        if (!requireCase(req, res, ownedCase || null)) return;
      }
      var order = null, audit = null;
      if (orderId) {
        order = (await pool.query('SELECT * FROM orders WHERE id=$1', [orderId])).rows[0] || null;
        if(!selectedCase)audit = (await pool.query('SELECT * FROM audits WHERE order_id=$1 ORDER BY created_at DESC LIMIT 1', [orderId])).rows[0] || null;
      }
      var lawyers = manager
        ? (await pool.query(`SELECT s.tg_id, s.name, COUNT(c.id)::int AS active_cases
            FROM staff s LEFT JOIN cases c ON c.lawyer_tg_id=s.tg_id AND COALESCE(c.data->>'_stage', '') <> 'Архив'
            WHERE s.role='lawyer' AND s.approved IS TRUE
            GROUP BY s.tg_id,s.name ORDER BY s.name,s.tg_id`)).rows
        : (await pool.query("SELECT tg_id, name FROM staff WHERE tg_id=$1 AND role='lawyer' AND approved IS TRUE", [req.tgUser.id])).rows;
      var request = null, reqId = parseInt(req.query.request_id) || 0;
      if (reqId && manager) {
        var rq = (await pool.query('SELECT id, text, created_at FROM reports WHERE id=$1', [reqId])).rows[0];
        if (rq) request = { id: rq.id, text: rq.text, created_at: rq.created_at, f: parseRequest(rq.text) };
      }
      res.json({
        ok: true, can_manage: manager, lawyers: lawyers, request: request,
        clients_group_notice: manager && require('./handoff-group-notice').canPublishClientNotice(process.env.CLIENTS_CHAT_ID, process.env.GROUP_CHAT_ID),
        ...(selectedCase ? {case_id:Number(selectedCase.id),case_assignment:require('./handoff-packet').assignmentView(selectedCase)} : {}),
        report: selectedCase?caseReport:audit ? { src: 'a', id: audit.id, text: audit.text, created_at: audit.created_at, order_id: audit.order_id, metadata: auditMetadata(audit) } : null,
        order: caseProfile|| (order ? {
          id: order.id, org: order.object_name || '', client: order.owner_name || '',
          owner: order.owner_name || '', name: order.object_name || '', zones: order.zones_info || '',
          inn: order.inn || '', cad_num: order.cad_num || '', service: order.service || '',
          address: order.address || '', contacts: order.contacts || '',
          region: guessRegion(order.address), kind: guessKind(order.object_type)
        } : null),
        audit_text: audit ? audit.text : ''
      });
    } catch (e) { console.error(e); res.json({ ok: false, error: e.message }); }
  });

  // Создание передачи юристу
  app.post('/api/handoff', async function (req, res) {
    if (!requireManager(req, res)) return;
    try {
      var d = req.body;
      if (d && (d.handoff_version === 2 || d.resume_case_id != null)) {
        if (!submitV2) submitV2 = require('./handoff-submit').createHandoffSubmitter({
          pool, ready: ensureTables, packetService, caseDocumentsService, telegram: bot.telegram, loadReport: getReport,
          pickChecklist, webappUrl: WEBAPP_URL,
        });
        return res.json(await submitV2({ body: d, user: req.tgUser, staff: req.staff }));
      }
      return res.status(409).json({ ok: false, code: 'HANDOFF_FORM_OUTDATED', error: 'Эта форма передачи устарела. Проверьте, не был ли клиент уже создан, затем откройте форму заново. Повтор без постоянного номера отправки остановлен, чтобы не создать дубликат.' });
    } catch (e) { console.error('api/handoff error:', e.message); res.status(e.status || 500).json({ ok: false, error: e.message, code: e.code,
      ...(typeof e.case_created === 'boolean' ? { case_created: e.case_created } : {}),
      ...(e.case_id ? { case_id: e.case_id } : {}),
      ...(typeof e.delivery_complete === 'boolean' ? { delivery_complete: e.delivery_complete, can_resume: e.can_resume === true } : {}),
      ...(e.manual_review ? { manual_review: true, retry: false } : {}) }); }
  });

  // Сохранение чек-листа
  app.post('/api/checklist/save', async function (req, res) {
    try {
      await ensureTables(); await ensureDeadlines();
      if (!req.body || typeof req.body !== 'object' || !req.body.case_id) {
        console.log('checklist save: пустое тело', req.get('Content-Type'), req.get('Content-Length'));
        return res.status(400).json({ ok: false, error: 'Пустой запрос (тип ' + (req.get('Content-Type') || '—') + ')' });
      }
      if (req.body.data != null && (typeof req.body.data !== 'object' || Array.isArray(req.body.data))) {
        return res.status(400).json({ ok: false, error: 'Ответы чек-листа должны быть объектом.' });
      }
      var id = parseInt(req.body.case_id);
      var c = (await pool.query('SELECT * FROM cases WHERE id=$1', [id])).rows[0];
      if (!requireCase(req, res, c)) return;
      if (!checklistExists(c.checklist_key)) return res.status(400).json({ ok: false, code: 'CHECKLIST_SETUP_REQUIRED', error: 'Сначала откройте карточку и выберите чек-лист клиента.' });
      var data = Object.assign({}, req.body.data || {});
      var expectedRevision = req.body.expectedRevision;
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        return res.status(409).json({ ok: false, code: 'checklist_version_required', error: 'Откройте чек-лист заново, чтобы сохранить актуальную версию.' });
      }
      var expectedNote = req.body.expectedNote == null ? null : req.body.expectedNote;
      if ((expectedNote !== null && typeof expectedNote !== 'string') ||
          (data._comment != null && typeof data._comment !== 'string')) {
        return res.status(400).json({ ok: false, error: 'Заметка должна быть текстом.' });
      }
      if (data._stage && !STAGES.includes(data._stage)) {
        return res.status(400).json({ ok: false, error: 'Неизвестный этап дела.' });
      }
      if (data._submittedOn && !validCalendarDate(data._submittedOn)) {
        return res.status(400).json({ ok: false, error: 'Укажите существующую дату подачи заявления.' });
      }
      var requestedNote = data._comment || '';
      var preserveNote = expectedNote !== null && expectedNote === requestedNote;
      var old = c.data || {}, subOn = null, due = null;
      if (data._stage === 'Подано' && !data._submittedOn) data._submittedOn = old._submittedOn || mskToday();
      if (data._submittedOn) {
        subOn = data._submittedOn;
        due = addWorkdays(subOn, decisionDays(c.region));
        data._decisionDue = due;
      } else delete data._decisionDue;
      var counts = checklistCounts(c, data);
      var done = counts ? counts.done : Math.max(0, parseInt(req.body.done) || 0);
      var total = counts ? counts.total : Math.max(0, parseInt(req.body.total) || 0);
      if (done > total || total > 1000) return res.status(400).json({ ok: false, error: 'Проверьте количество пунктов чек-листа.' });
      var nowDone = total > 0 && done >= total;
      var saved = (await pool.query(
        `WITH checklist_before AS MATERIALIZED (
          SELECT id AS prior_id,data AS prior_data,completed_at AS prior_completed_at FROM cases WHERE id=$4 FOR UPDATE
        ) UPDATE cases SET data=($1::jsonb - '_handoff' - '_workspaceNote' - '_comment' - '_lastClientAction')
          || CASE WHEN data ? '_handoff' THEN jsonb_build_object('_handoff', data -> '_handoff') ELSE '{}'::jsonb END
          || CASE WHEN data ? '_lastClientAction' THEN jsonb_build_object('_lastClientAction', data -> '_lastClientAction') ELSE '{}'::jsonb END
          || CASE WHEN data ? '_workspaceNote' THEN jsonb_build_object('_workspaceNote', data -> '_workspaceNote') ELSE '{}'::jsonb END
          || CASE
            WHEN $5 OR ((data ? '_workspaceNote') AND NOT ($1::jsonb ? '_comment'))
              THEN CASE WHEN data ? '_comment' THEN jsonb_build_object('_comment', data -> '_comment') ELSE '{}'::jsonb END
            WHEN $1::jsonb ? '_comment' THEN jsonb_build_object('_comment', $7::text)
            ELSE '{}'::jsonb
          END,
          checklist_revision=checklist_revision + CASE WHEN
            (data - '_handoff' - '_workspaceNote' - '_comment' - '_lastClientAction') = ($1::jsonb - '_handoff' - '_workspaceNote' - '_comment' - '_lastClientAction') THEN 0 ELSE 1 END,
          stage_history=CASE WHEN COALESCE(NULLIF(data->>'_stage',''),'Сбор документов') =
              COALESCE(NULLIF($1::jsonb->>'_stage',''),'Сбор документов') THEN stage_history
            ELSE stage_history || jsonb_build_array(jsonb_build_object(
              'from_stage',COALESCE(NULLIF(data->>'_stage',''),'Сбор документов'),
              'to_stage',COALESCE(NULLIF($1::jsonb->>'_stage',''),'Сбор документов'),
              'actor',$11::bigint::text,'name',(SELECT name FROM staff WHERE tg_id=$11),
              'source','checklist','at',clock_timestamp(),'revision',checklist_revision+1,
              'decision_due',$10::date)) END,
          done=$2, total=$3, completed_at=` + (nowDone ? 'COALESCE(completed_at, NOW())' : 'NULL') + `,
          submitted_on=$9::date, decision_due=$10::date,
          reminded_on=CASE WHEN decision_due IS DISTINCT FROM $10::date THEN NULL ELSE reminded_on END
          FROM checklist_before
          WHERE id=$4 AND checklist_before.prior_id=cases.id
          AND COALESCE(data->>'_stage','') <> 'Архив'
          AND EXISTS (SELECT 1 FROM staff current_actor WHERE current_actor.tg_id=$11 AND current_actor.approved IS TRUE
            AND (current_actor.role='manager' OR $12::boolean OR current_actor.role='lawyer' AND cases.lawyer_tg_id=current_actor.tg_id))
          ${req.workspaceAccess ? `AND cases.lawyer_tg_id=$11
            AND EXISTS (SELECT 1 FROM workspace_sessions w JOIN staff s ON s.tg_id=w.staff_id
              WHERE w.token_digest=$13 AND s.tg_id=$11 AND s.role='lawyer' AND s.approved IS TRUE
                AND w.revoked_at IS NULL AND w.expires_at>clock_timestamp())` : ''}
          AND (checklist_revision=$8 OR
            (data - '_handoff' - '_workspaceNote' - '_comment' - '_lastClientAction') = ($1::jsonb - '_handoff' - '_workspaceNote' - '_comment' - '_lastClientAction'))
          AND (
            $5 OR COALESCE(data ->> '_comment', '') = $7
            OR ($6::text IS NOT NULL AND COALESCE(data ->> '_comment', '') = $6)
            OR ($6::text IS NULL AND (NOT COALESCE(data ? '_workspaceNote', false) OR NOT ($1::jsonb ? '_comment')))
          )
          RETURNING COALESCE(data ->> '_comment', '') AS note, checklist_revision,
            (stage_history -> -1) - 'actor' AS latest_stage_event,
            checklist_before.prior_data AS previous_data,checklist_before.prior_completed_at AS previous_completed_at`,
        [data, done, total, id, preserveNote, expectedNote, requestedNote, expectedRevision, subOn, due,req.tgUser.id,canManageCases({approved:true,role:'auditor'},req.tgUser.id),
          ...(req.workspaceAccess ? [req.workspaceAccess.digest] : [])]
      )).rows[0];
      if (!saved) {
        var latest = (await pool.query("SELECT to_jsonb(c) AS access_case, actor.tg_id,actor.role,actor.approved,COALESCE(c.data ->> '_comment', '') AS note, c.checklist_revision, (c.data - '_handoff' - '_workspaceNote' - '_comment' - '_lastClientAction') IS DISTINCT FROM ($2::jsonb - '_handoff' - '_workspaceNote' - '_comment' - '_lastClientAction') AS checklist_changed FROM cases c LEFT JOIN staff actor ON actor.tg_id=$3 WHERE c.id=$1", [id, data,req.tgUser.id])).rows[0];
        if (req.workspaceAccess && !await req.workspaceAccess.recheck(res)) return;
        if (!latest) return res.status(404).json({ ok: false, error: 'Клиент не найден' });
        if(!canAccessCase(latest,req.tgUser.id,latest.access_case))return res.status(403).json({ok:false,code:'CASE_FORBIDDEN',error:'Этот клиент недоступен вашему аккаунту.'});
        if (latest.access_case?.data?._stage === 'Архив') {
          // A lost response to an archive save is safe to acknowledge, never to rewrite.
          if (!latest.checklist_changed && latest.note === requestedNote && Number(latest.checklist_revision) === expectedRevision + 1)
            return res.json({ ok: true, note: latest.note, revision: Number(latest.checklist_revision), replayed: true });
          return res.status(409).json({ ok: false, code: 'checklist_conflict', revision: Number(latest.checklist_revision),
            error: 'Клиент в архиве. Откройте актуальную карточку и подтвердите возврат в работу.' });
        }
        var checklistConflict = latest.checklist_changed && Number(latest.checklist_revision) !== expectedRevision;
        return res.status(409).json({
          ok: false, code: checklistConflict ? 'checklist_conflict' : 'note_conflict', note: latest.note,
          revision: Number(latest.checklist_revision),
          error: checklistConflict ? 'Пункты чек-листа изменились в другом окне. Ваши правки сохранены на устройстве. Откройте актуальную версию перед продолжением.' :
            'Заметку изменили в другом окне. Откройте чек-лист заново или выберите, какую версию сохранить.',
        });
      }

      // An exact concurrent replay may pass the equality branch after another
      // save committed. Notify only the transition this locked write observed.
      old = saved.previous_data || {};
      var CLIENTS = process.env.CLIENTS_CHAT_ID;
      // Новые красные флаги ЕГРН → сразу уведомление
      var labels = flagLabels(c.checklist_key);
      var fresh = Object.keys(labels).filter(function (fid) {
        return data[fid] && data[fid].s === 'yes' && !(old[fid] && old[fid].s === 'yes');
      });
      if (fresh.length) {
        var msg = '🚩 <b>Красный флаг ЕГРН</b>\n🏢 ' + esc(c.org) + (c.inn ? ' · ИНН ' + esc(c.inn) : '') + '\n\n' +
          fresh.map(function (fid) { return '• ' + esc(labels[fid]) + (data[fid].c ? ' — ' + esc(data[fid].c) : ''); }).join('\n') +
          '\n\n⚖️ ' + esc(c.lawyer_name) + '\n#заявка' + c.id;
        if (CLIENTS) { try { await bot.telegram.sendMessage(CLIENTS, msg, { parse_mode: 'HTML' }); } catch (e) { console.error(e.message); } }
        try { await notifyCaseCreator(c,msg); } catch (e) { console.error(e.message); }
      }
      if (data._stage && data._stage !== old._stage && CLIENTS) {
        var stageMsg = data._stage === 'Подано'
          ? '📤 <b>Заявление подано</b>\n🏢 ' + esc(c.org) + (c.inn ? ' · ИНН ' + esc(c.inn) : '') +
            '\n🗓 Решение ожидается до <b>' + ruDate(data._decisionDue) + '</b> (' + decisionDays(c.region) + ' раб. дней, ' + ({ 'МО': 'Подмосковье', 'СПб': 'Санкт-Петербург' }[c.region] || 'Москва') + ')'
          : '📌 <b>' + esc(c.org) + '</b>: ' + esc(data._stage);
        try { await bot.telegram.sendMessage(CLIENTS, stageMsg + '\n⚖️ ' + esc(c.lawyer_name) + '\n#заявка' + c.id, { parse_mode: 'HTML' }); } catch (e) { console.error(e.message); }
      }
      if (nowDone && !saved.previous_completed_at && CLIENTS) {
        await bot.telegram.sendMessage(CLIENTS, '✅ <b>Чек-лист выполнен</b>\n🏢 ' + esc(c.org) + '\n⚖️ ' + esc(c.lawyer_name) + '\n#заявка' + c.id, { parse_mode: 'HTML' });
      }
      res.json({ ok: true, note: saved.note, revision: Number(saved.checklist_revision), submittedOn: data._submittedOn || null, decisionDue: data._decisionDue || null,
        stageEvent: saved.latest_stage_event || null });
    } catch (e) { console.error(e); res.json({ ok: false, error: e.message }); }
  });

  // Запрос недостающих документов: в «Заявки по клиенту» и менеджеру
  app.post('/api/checklist/request', async function (req, res) {
    if (typeof req.body?.action === 'string' && req.body.action.startsWith('folder_')) {
      try {
        await ensureTables();
        return await getFolder().manage(req,res);
      } catch (error) {
        if ([400,403,409,413,429,502].includes(error.status))
          return res.status(error.status).json({ok:false,error:error.message});
        console.error('case folder:',error.code || 'unavailable');
        return res.status(500).json({ok:false,error:'Не удалось подтвердить действие. Обновите папку.'});
      }
    }
    if (typeof req.body?.action === 'string' && req.body.action.startsWith('share_')) {
      try {
        await ensureTables();
        return await getSharing().manage(req, res);
      } catch (error) {
        if (error.code === 'CHECKLIST_SHARE') return res.status(error.status).json({ ok:false, error:error.message });
        console.error('checklist sharing:',error.code || 'unavailable');
        return res.status(500).json({ ok:false, error:'Не удалось подтвердить действие. Обновите список коллег.' });
      }
    }
    if (['return_for_rework', 'resolve_rework', 'get_rework'].includes(req.body?.action)) return rework.handle(req, res);
    try {
      await ensureTables(); await ensureDeadlines();
      var c = (await pool.query('SELECT * FROM cases WHERE id=$1', [parseInt(req.body.case_id)])).rows[0];
      if (!requireCase(req, res, c)) return;
      if (c.data?._stage === 'Архив') return res.status(409).json({ ok: false, code: 'CHECKLIST_CASE_ARCHIVED', error: 'Для запроса документов сначала верните клиента в работу.' });
      var list = (req.body.missing || []).map(function (x) { return String(x).slice(0, 200); }).slice(0, 40);
      if (!list.length) return res.json({ ok: false, error: 'Список пуст' });
      if (req.workspaceAccess && !await req.workspaceAccess.recheck(res)) return;
      var msg = '📨 <b>Запросить документы у клиента</b>\n🏢 ' + esc(c.org) + (c.inn ? ' · ИНН ' + esc(c.inn) : '') + '\n\n' +
        list.map(function (x) { return '• ' + esc(x); }).join('\n') +
        '\n\n⚖️ ' + esc(req.staff.name || c.lawyer_name) + '\n#заявка' + c.id;
      var sent = 0;
      if (process.env.CLIENTS_CHAT_ID) { try { await bot.telegram.sendMessage(process.env.CLIENTS_CHAT_ID, msg, { parse_mode: 'HTML' }); sent++; } catch (e) { console.error(e.message); } }
      try { if(await notifyCaseCreator(c,msg))sent++; } catch (e) { console.error(e.message); }
      res.json({ ok: sent > 0, error: sent ? null : 'Не удалось отправить' });
    } catch (e) { console.error(e); res.json({ ok: false, error: e.message }); }
  });

  app.get('/handoff', function (req, res) { res.send(handoffPage()); });

  var auth = require('./auth');

  app.get('/checklist', asyncHandler(async function (req, res) {
    await ensureTables(); await ensureDeadlines();
    var caseId = parseInt(req.query.case_id) || 0;
    if (req.query.print) {
      // Версия для печати открывается в обычном браузере — по подписанной ссылке
      if (!auth.checkCaseSig(caseId, req.query.exp, req.query.sig)) return res.status(403).send('Ссылка для печати устарела. Нажмите «Печать» в чек-листе ещё раз.');
      var c = (await pool.query('SELECT * FROM cases WHERE id=$1', [caseId])).rows[0];
      if (!c || !checklistExists(c.checklist_key)) return res.status(404).send('Сначала выберите чек-лист клиента.');
      c._sigqs = '&exp=' + encodeURIComponent(req.query.exp) + '&sig=' + encodeURIComponent(req.query.sig);
      if (req.query.print === 'full') return res.send(printPage(c, LISTS[c.checklist_key]));
      return res.send(printCompact(c, LISTS[c.checklist_key]));
    }
    res.set('Cache-Control', 'no-store').send(checklistBoot(caseId));
  }));

  // Сам чек-лист отдаётся только сотруднику (проверка подписи Telegram — в auth.js)
  app.post('/checklist/view', asyncHandler(async function (req, res) {
    await ensureTables(); await ensureDeadlines();
    try {
      // Reuse the established authenticated checklist address: an additional
      // API path may be intercepted by the hosting provider's browser check.
      if (req.query.folder !== undefined) return await getFolder().read(req, res);
      if (req.query.shared !== undefined) return await getSharing().read(req, res);
      if (req.query.sync !== undefined) return await syncChecklist(req, res);
      if (req.query.manage === '1') {
        const changed = await getChecklistClientActions().change(req.query.case_id, req.tgUser.id, req.body || {}, req.workspaceAccess);
        return res.json({ ok: true, ...changed });
      }
      if (req.query.setup === '1') {
        const configured = await getChecklistSetup().initialize(req.query.case_id, req.tgUser.id, req.body || {}, req.workspaceAccess);
        return res.json({ ok: true, case_id: Number(configured.id), checklist_key: configured.checklist_key, revision: Number(configured.checklist_revision) });
      }
      var c = await getChecklistSetup().prepare(req.query.case_id, req.tgUser.id, req.workspaceAccess);
      if (req.workspaceAccess && !await req.workspaceAccess.recheck(res)) return;
      const desktop = req.workspaceCaseId === Number(c.id);
      if (desktop) res.set('X-LRS-Workspace-Case', String(c.id));
      const html = checklistExists(c.checklist_key) ? checklistPage(c, LISTS[c.checklist_key], req.tgUser.id, desktop, req.staff) : require('./checklist-setup').setupPage(c, req.tgUser.id, desktop);
      res.set('Cache-Control', 'no-store').set('X-LRS-Checklist-View', '1').send(html);
    } catch (error) {
      if (error.status) return res.status(error.status).json({ ok: false, code: error.code, error: error.message });
      throw error;
    }
  }));

  app.get('/api/checklist/reminders', async function (req, res) {
    try {
      await ensureTables(); await ensureDeadlines();
      var client = (await pool.query('SELECT * FROM cases WHERE id=$1', [parseInt(req.query.case_id) || 0])).rows[0];
      if (!requireCase(req, res, client)) return;
      var rows = (await pool.query('SELECT id, remind_on, deadline, text, created_name, sent_at, delivery, created_by, created_at FROM case_reminders WHERE case_id=$1 AND done = false ORDER BY remind_on, id', [parseInt(req.query.case_id) || 0])).rows;
      var delivery = require('./reminder-delivery');
      var recipients = require('./reminder-recipients');
      var checked = await recipients.loadRecipientAccess(pool, client, rows.map(r => r.created_by), Date.now());
      client = checked.client;
      if (!requireCase(req, res, client)) return;
      if (req.workspaceAccess && !await req.workspaceAccess.recheck(res)) return;
      var access = checked.access;
      var decisionAccess = Object.assign({}, access, { allowed: access.allowed.filter(id => id === String(client.lawyer_tg_id)), next_at: reminderRetryAt(access.next_at,true) });
      res.json({ ok: true, decisionDeliveryStatus: delivery.decisionReminderStatus(client, process.env.CLIENTS_CHAT_ID, Date.now(), when => reminderRetryAt(when,true), decisionAccess), items: rows.map(function (r) {
        var wanted = recipients.recipientIds([client.lawyer_tg_id,r.created_by]);
        var currentAccess = Object.assign({}, access, { allowed: access.allowed.filter(id => wanted.includes(id)), next_at: reminderRetryAt(access.next_at,false) });
        var status = delivery.caseReminderStatus(r, client.lawyer_tg_id, Date.now(), when => reminderRetryAt(when,false), currentAccess);
        return { id: r.id, date: storedDate(r.remind_on), deadline: storedDate(r.deadline) || null,
          canEditDeadline: recipients.canEditDeadline(req.staff, req.tgUser.id, client, r),
          text: r.text, by: r.created_name, sent: status.state === 'confirmed', deliveryStatus: status };
      }) });
    } catch (e) { console.error(e); res.json({ ok: false, error: e.message }); }
  });
  app.post('/api/checklist/reminders', async function (req, res) {
    var connection;
    try {
      await ensureTables(); await ensureDeadlines();
      // Use the existing authenticated checklist address for deadline-only updates.
      if (req.body.action === 'deadline') {
        if (![req.body.case_id,req.body.id].every(n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647) ||
            ![req.body.deadline,req.body.expectedDeadline].every(d => d === null || validCalendarDate(d) && !d.startsWith('0000-'))) {
          return res.status(400).json({ok:false,error:'Проверьте номер напоминания и срок выполнения.'});
        }
        const change = await require('./reminder-recipients').setDeadline(pool,req.tgUser.id,req.body,req.workspaceAccess);
        if (change.error) return res.status(change.status).json({ok:false,error:change.error});
        return res.json({ok:true,id:change.id,deadline:change.deadline});
      }
      var id = parseInt(req.body.case_id) || 0, date = req.body.date, text = String(req.body.text || '').trim().slice(0, 300);
      var deadline = req.body.deadline == null || req.body.deadline === '' ? null : req.body.deadline;
      var requestId = req.body.request_id;
      if (typeof requestId !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(requestId))
        return res.status(409).json({ok:false,code:'REMINDER_REQUEST_REQUIRED',error:'Скопируйте текст напоминания и обновите форму перед сохранением.'});
      if (!validCalendarDate(date) || date.startsWith('0000-')) return res.status(400).json({ ok: false, error: 'Укажите дату напоминания.' });
      if (deadline !== null && (!validCalendarDate(deadline) || deadline < date))
        return res.status(400).json({ ok: false, error: 'Срок выполнения должен совпадать с датой напоминания или быть позже.' });
      if (!text) return res.status(400).json({ ok: false, error: 'Напишите, о чём напомнить' });
      var client = (await pool.query('SELECT * FROM cases WHERE id=$1', [id])).rows[0];
      if (!requireCase(req, res, client)) return;
      connection = await pool.connect(); await connection.query('BEGIN');
      // Hold the current assignment and approval through the short mutation.
      // PostgreSQL rechecks rows if this read waits behind a role/owner change.
      var actor = (await connection.query(`SELECT c.id,actor.name,c.data->>'_stage' AS stage FROM cases c JOIN staff actor ON actor.tg_id=$2
        WHERE c.id=$1 AND actor.approved IS TRUE
          AND (actor.role='manager' OR $3::boolean OR actor.role='lawyer' AND c.lawyer_tg_id=actor.tg_id)
        FOR SHARE OF c,actor`, [id,req.tgUser.id,canManageCases({approved:true,role:'auditor'},req.tgUser.id)])).rows[0];
      if (!actor || (req.workspaceAccess && !await req.workspaceAccess.allowed(connection))) {
        await connection.query('ROLLBACK');
        return res.status(403).json({ok:false,code:'CASE_FORBIDDEN',error:'Этот клиент недоступен вашему аккаунту.'});
      }
      if (actor.stage === 'Архив') {
        await connection.query('ROLLBACK');
        return res.status(409).json({ok:false,code:'CASE_ARCHIVED',error:'Клиент в архиве. Сначала верните его в работу.'});
      }
      // Old retries without an explicit deadline must keep their original signature.
      var signature = require('node:crypto').createHash('sha256').update(JSON.stringify(deadline ? [date,text,deadline] : [date,text])).digest('hex');
      var r = (await connection.query(`INSERT INTO case_reminders(case_id,remind_on,text,created_by,created_name,request_id,request_signature,deadline)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(case_id,created_by,request_id) WHERE request_id IS NOT NULL DO NOTHING RETURNING id,done,to_char(deadline,'YYYY-MM-DD') AS deadline`,
      [id,date,text,req.tgUser.id,actor.name,requestId.toLowerCase(),signature,deadline])).rows[0];
      var replayed = !r;
      if (!r) {
        r = (await connection.query("SELECT id,request_signature,done,to_char(deadline,'YYYY-MM-DD') AS deadline FROM case_reminders WHERE case_id=$1 AND created_by=$2 AND request_id=$3",[id,req.tgUser.id,requestId.toLowerCase()])).rows[0];
        if (!r || r.request_signature !== signature) { await connection.query('ROLLBACK'); return res.status(409).json({ok:false,code:'REMINDER_REQUEST_CHANGED',error:'Этот номер сохранения уже использован с другим напоминанием. Продолжите исходное сохранение без изменения текста и даты.'}); }
      }
      await connection.query('COMMIT'); res.json({ ok: true, id: r.id, deadline: r.deadline, replayed, done: r.done === true });
    } catch (e) { if(connection)await connection.query('ROLLBACK').catch(()=>{});console.error(e);res.status(500).json({ok:false,error:'Не удалось подтвердить сохранение напоминания. Повторите проверку без изменения исходной отправки.'}); }
    finally {if(connection)connection.release();}
  });
  app.post('/api/checklist/reminders/done', async function (req, res) {
    try {
      await ensureTables(); await ensureDeadlines();
      if (!await require('./reminder-recipients').completeReminder(pool, parseInt(req.body.id) || 0, req.tgUser.id, req.workspaceAccess)) return res.status(403).json({ ok: false, code: 'CASE_FORBIDDEN', error: 'Этот клиент недоступен вашему аккаунту.' });
      res.json({ ok: true });
    }
    catch (e) { console.error(e); res.json({ ok: false, error: e.message }); }
  });

  app.post('/api/checklist/printlink', asyncHandler(async function (req, res) {
    await ensureTables(); await ensureDeadlines();
    var id = parseInt(req.body.case_id) || 0;
    var client = (await pool.query('SELECT * FROM cases WHERE id=$1', [id])).rows[0];
    if (!requireCase(req, res, client)) return;
    if (!checklistExists(client.checklist_key)) return res.status(409).json({ ok: false, code: 'CHECKLIST_SETUP_REQUIRED', error: 'Сначала выберите чек-лист клиента.' });
    if (req.workspaceAccess && !await req.workspaceAccess.recheck(res)) return;
    res.json({ ok: true, url: (process.env.WEBAPP_URL || '') + '/checklist?case_id=' + id + '&print=1&' + auth.signCase(id, 24) });
  }));
}

var BASE_CSS = [
  '*{box-sizing:border-box;margin:0;padding:0}',
  'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:var(--tg-theme-bg-color,#0f172a);color:var(--tg-theme-text-color,#f1f5f9);padding:16px 16px 110px}',
  'h1{font-size:20px;font-weight:700;margin-bottom:4px;padding-top:6px}',
  '.sub{font-size:13px;color:var(--tg-theme-hint-color,#64748b);margin-bottom:18px}',
  '.field{margin-bottom:14px}',
  'label.l{display:block;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--tg-theme-hint-color,#64748b);margin-bottom:6px}',
  'input,select,textarea{width:100%;padding:12px 14px;background:var(--tg-theme-secondary-bg-color,#1e293b);border:1.5px solid transparent;border-radius:12px;color:var(--tg-theme-text-color,#f1f5f9);font-size:15px;outline:none;font-family:inherit;-webkit-appearance:none}',
  'textarea{resize:vertical;min-height:80px}',
  '.pills{display:flex;gap:8px;flex-wrap:wrap}',
  '.pill{padding:9px 14px;background:var(--tg-theme-secondary-bg-color,#1e293b);border-radius:10px;font-size:14px;cursor:pointer;border:1.5px solid transparent;user-select:none}',
  '.pill.on{border-color:var(--tg-theme-button-color,#6366f1);color:var(--tg-theme-button-color,#6366f1)}',
  '.audit{background:var(--tg-theme-secondary-bg-color,#1e293b);border-radius:12px;padding:12px 14px;font-size:14px;white-space:pre-wrap;line-height:1.45}',
  '.bottom{position:fixed;bottom:0;left:0;right:0;padding:12px 16px;background:var(--tg-theme-bg-color,#0f172a);border-top:1px solid rgba(128,128,128,.25);display:flex;gap:8px}',
  '.btn{flex:1;padding:15px;background:var(--tg-theme-button-color,#6366f1);color:var(--tg-theme-button-text-color,#fff);border:none;border-radius:14px;font-size:16px;font-weight:600;cursor:pointer}',
  '.btn.sec{flex:0 0 auto;background:var(--tg-theme-secondary-bg-color,#1e293b);color:var(--tg-theme-text-color,#f1f5f9)}',
  '.btn:disabled{opacity:.5}'
].join('\n');

function handoffClient() {
  var tg = (window.Telegram && window.Telegram.WebApp) || { ready: function () {}, expand: function () {}, close: function () { history.back(); }, showAlert: function (m, cb) { alert(m); if (cb) cb(); }, initDataUnsafe: {} };
  tg.ready(); tg.expand();
  var scheme = tg.colorScheme || (window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = scheme;
  try { tg.setHeaderColor(scheme === 'dark' ? '#070B16' : '#E8EEF6'); tg.setBackgroundColor(scheme === 'dark' ? '#070B16' : '#E8EEF6'); } catch (e) {}
  var Q = new URLSearchParams(location.search);
  var orderId = Q.get('order_id') || '';
  var requestId = Q.get('request_id') || '';
  if (requestId) {
    $('back').hidden = false;
    try { tg.BackButton.show(); tg.BackButton.onClick(function () { location.href = '/requests'; }); } catch (e) {}
  }
  var S = { lawyer: null, region: 'МСК', kind: 'Общепит', service: 'Получение', priority: 'обычный' };
  var REP = null; // выбранный отчёт {src,id,text}
  function $(i) { return document.getElementById(i); }
  function mark(g, v) { S[g] = v; document.querySelectorAll('[data-g=' + g + '] .pill').forEach(function (p) { p.classList.toggle('on', p.dataset.v === v); }); }
  document.querySelectorAll('[data-g]').forEach(function (box) { box.addEventListener('click', function (e) { var p = e.target.closest('.pill'); if (p) mark(box.dataset.g, p.dataset.v); }); });

  function fmtDate(s) { var d = new Date(s); return ('0' + d.getDate()).slice(-2) + '.' + ('0' + (d.getMonth() + 1)).slice(-2) + '.' + String(d.getFullYear()).slice(2); }
  function preview(t) { return String(t || '').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim(); }

  function applyReportMetadata(metadata) {
    if (!metadata) return;
    if (['Получение', 'Продление', 'Переоформление'].indexOf(metadata.service) !== -1) mark('service', metadata.service);
    if (metadata.org && !$('org').value.trim()) $('org').value = metadata.org;
    if (metadata.address && !$('address').value.trim()) $('address').value = metadata.address;
  }

  function choose(it) {
    REP = it ? { src: it.src, id: it.id, text: it.text } : null;
    $('results').innerHTML = '';
    var box = $('chosen');
    if (!REP) { box.hidden = true; $('rq').hidden = false; return; }
    $('rq').hidden = true; box.hidden = false;
    $('chosen-text').textContent = preview(it.text);
    var meta = $('chosen-meta');
    if (it.kind === 'order') {
      meta.textContent = it.linked ? 'Заявка' + (it.order_id ? ' #' + it.order_id : '') + ' + отчёт аудитора: прикрепится вместе с фото' : 'Заявка' + (it.order_id ? ' #' + it.order_id : '') + ': отчёта в ответах нет. Найдите отчёт отдельно';
      meta.className = 'chosen-m' + (it.linked ? '' : ' no');
    } else {
      meta.textContent = 'Отчёт' + (it.order_id ? ' по заявке #' + it.order_id : '') + ', ' + (it.author ? it.author + ', ' : '') + fmtDate(it.created_at);
      meta.className = 'chosen-m';
    }
    try { tg.HapticFeedback.selectionChanged(); } catch (e) {}
    fillFrom(it.text);
    applyReportMetadata(it.metadata);
    fetch('/api/reports/get?src=' + it.src + '&id=' + it.id).then(function (r) { return r.json(); }).then(function (d) {
      if (!d.ok || !REP || REP.id !== it.id || REP.src !== it.src) return;
      if (d.text) { REP.text = d.text; $('chosen-text').textContent = preview(d.text); fillFrom(d.text); }
      applyReportMetadata(d.metadata);
    });
  }
  // ── Контакты: несколько человек, у каждого имя, телефон, ник в Telegram
  var PHONE_RE = /(?:\+7|8|7)[\s\-()]*\d{3}[\s\-()]*\d{3}[\s\-]*\d{2}[\s\-]*\d{2}/g;
  function digits(x) { return String(x || '').replace(/\D/g, '').replace(/^8/, '7'); }
  function normPhone(x) { var d = digits(x); return d.length === 11 ? '+7 ' + d.slice(1, 4) + ' ' + d.slice(4, 7) + '-' + d.slice(7, 9) + '-' + d.slice(9) : x; }
  function contactRows() { return Array.prototype.slice.call(document.querySelectorAll('#contacts .ct')); }
  function readContacts() {
    return contactRows().map(function (r) {
      return { name: r.querySelector('.c-name').value.trim(), phone: r.querySelector('.c-phone').value.trim(), tg: r.querySelector('.c-tg').value.trim().replace(/^https?:\/\/t\.me\//i, '') };
    }).filter(function (c) { return c.name || c.phone || c.tg; });
  }
  function addContact(c, force) {
    c = c || {};
    var rows = contactRows();
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i], ph = r.querySelector('.c-phone'), nm = r.querySelector('.c-name'), tgi = r.querySelector('.c-tg');
      var same = (c.phone && digits(ph.value) && digits(ph.value) === digits(c.phone)) || (c.tg && tgi.value && tgi.value.replace('@', '').toLowerCase() === c.tg.replace('@', '').toLowerCase());
      var empty = !nm.value && !ph.value && !tgi.value;
      if (same || (empty && !force)) {
        if (c.name && !nm.value) nm.value = c.name;
        if (c.phone && !ph.value) ph.value = normPhone(c.phone);
        if (c.tg && !tgi.value) tgi.value = c.tg.charAt(0) === '@' ? c.tg : '@' + c.tg;
        return r;
      }
    }
    var row = document.createElement('div'); row.className = 'ct';
    row.innerHTML = '<input class="c-name" placeholder="Имя" autocomplete="off">' +
      '<input class="c-phone" placeholder="+7 ..." inputmode="tel" autocomplete="off">' +
      '<input class="c-tg" placeholder="@ник в Telegram" autocomplete="off">' +
      '<button type="button" class="c-x" aria-label="Удалить контакт">✕</button>';
    row.querySelector('.c-name').value = c.name || '';
    row.querySelector('.c-phone').value = c.phone ? normPhone(c.phone) : '';
    row.querySelector('.c-tg').value = c.tg ? (c.tg.charAt(0) === '@' ? c.tg : '@' + c.tg) : '';
    row.querySelector('.c-x').onclick = function () { row.remove(); if (!contactRows().length) addContact({}, true); };
    $('contacts').appendChild(row);
    return row;
  }
  $('add-contact').onclick = function () { var r = addContact({}, true); r.querySelector('.c-name').focus(); };

  // Разбор контактов из текста: каждый телефон со своим именем и ником
  function cleanName(x) {
    var n = String(x || '').replace(/(?:https?:\/\/)?t\.me\/\S+|@[A-Za-z0-9_]+/g, ' ')
      .replace(/^[^A-Za-zА-Яа-яЁё]*(Контакты|Клиент|Имя клиента|Номер|Телефон|Тел)\s*:?\s*:?/i, ' ')
      .replace(/[^A-Za-zА-Яа-яЁё\s\-]/g, ' ').replace(/\s+/g, ' ').trim()
      .split(' ').filter(function (w) { return !/^(доп|доб|тел|моб|сумма|оплата|руб|и|номер)$/i.test(w); }).join(' ');
    n = n.split(' ').slice(0, 3).join(' ');
    return n.length > 40 || /^(контакты|клиент|номер|телефон)$/i.test(n) ? '' : n;
  }
  function nicksIn(x) { return (String(x || '').match(/(?:@|t\.me\/)([A-Za-z][A-Za-z0-9_]{3,31})/g) || []).map(function (v) { return '@' + v.replace(/^(@|t\.me\/)/, ''); }); }
  function parseContacts(t) {
    var out = [];
    String(t || '').split('\n').forEach(function (line) {
      var ms = [], m, re = new RegExp(PHONE_RE.source, 'g');
      while ((m = re.exec(line))) ms.push({ ph: m[0], start: m.index, end: m.index + m[0].length });
      if (!ms.length) {
        var nk = nicksIn(line);
        if (nk.length) out.push({ name: cleanName(line), phone: '', tg: nk[0] });
        return;
      }
      var before = line.slice(0, ms[0].start);
      ms.forEach(function (x, k) {
        var after = line.slice(x.end, k + 1 < ms.length ? ms[k + 1].start : line.length);
        var name = cleanName(after) || (k === 0 ? cleanName(before) : '');
        var nk = nicksIn(after);
        if (!nk.length && k === 0) nk = nicksIn(before);
        out.push({ name: name, phone: x.ph, tg: nk[0] || '' });
      });
    });
    return out;
  }

  // Заполняем пустые поля из текста заявки или отчёта
  function fillFrom(t) {
    t = String(t || '').replace(/[*`]/g, '');
    function set(id, v) { if (v && !$(id).value.trim()) $(id).value = v.replace(/^[\s:]+/, '').trim(); }
    function grab(re) { var m = t.match(re); return m ? m[1].trim() : ''; }
    set('inn', grab(/ИНН[^\d\n]*(\d{10,12})/i));
    set('cad_num', (t.match(/\b\d{2}:\d{2}:\d{6,7}:\d{1,9}\b/) || [''])[0]);
    var owner = grab(/(?:Чей объект|Наименование организации)\s*:\s*:?\s*([^\n]+)/i) || grab(/^\s*((?:ООО|ИП|АО|ПАО|ЗАО)\s*[^\n]*)/im);
    var oname = grab(/Название(?: объекта)?\s*:\s*([^\n]+)/i);
    set('org', owner && oname && owner.indexOf(oname) === -1 ? owner + ' (' + oname + ')' : owner || oname);
    set('address', grab(/Адрес(?: лицензирования)?\s*:\s*([^\n]+)/i));
    var who = grab(/(?:Имя клиента|Клиент)\s*:\s*:?\s*([А-Яа-яЁёA-Za-z][^\n+\d]*)/i);
    var list = parseContacts(t);
    if (who) { if (list.length && !list[0].name) list[0].name = who.trim(); else if (!list.length) list.push({ name: who.trim() }); }
    list.forEach(function (c) { addContact(c); });
    var tp = grab(/(?:Тип|Вид объекта)\s*:\s*([^\n]+)/i);
    var head = (tp + ' ' + t.slice(0, 300));
    var TOB = /табак|хука[ -]?маркет|hookah[ -]?market|вейп|никотин|(^|[^А-Яа-яЁёA-Za-z])ХМ([^А-Яа-яЁёA-Za-z]|$)/i;
    if (/табак/i.test(head)) mark('kind', 'Табак'); else if (/общепит/i.test(head)) mark('kind', 'Общепит'); else if (TOB.test(t)) mark('kind', 'Табак'); else if (/магазин|розниц/i.test(head)) mark('kind', 'Магазин');
    var explicitService = grab(/(?:^|\n)\s*Услуга\s*:\s*(Получение|Продление|Переоформление)(?=\s|$|[.,;])/i);
    var serviceSource = explicitService || head;
    if (/переоформ/i.test(serviceSource)) mark('service', 'Переоформление'); else if (/продлен/i.test(serviceSource)) mark('service', 'Продление'); else if (/получен/i.test(serviceSource)) mark('service', 'Получение');
    if (/московская обл|городской округ/i.test(t)) mark('region', 'МО'); else if (/москва/i.test(head)) mark('region', 'МСК');
  }
  $('chosen-x').onclick = function () { choose(null); $('rq').focus(); };
  addContact({}, true);

  var timer = null, seq = 0;
  function search() {
    var q = $('rq').value.trim(), my = ++seq;
    fetch('/api/reports/search?q=' + encodeURIComponent(q)).then(function (r) { return r.json(); }).then(function (d) {
      if (my !== seq) return;
      var box = $('results'); box.innerHTML = '';
      if (!d.ok) return;
      if (!d.items.length) { var e = document.createElement('div'); e.className = 'empty'; e.textContent = q ? 'Ничего не нашлось. Попробуйте часть адреса или ИНН.' : 'Отчётов пока нет'; box.appendChild(e); return; }
      d.items.forEach(function (it) {
        var row = document.createElement('button'); row.type = 'button'; row.className = 'res';
        var t = document.createElement('div'); t.className = 'res-t'; t.textContent = preview(it.text).slice(0, 160);
        var m = document.createElement('div'); m.className = 'res-m';
        var tag = document.createElement('span');
        if (it.kind === 'order') { tag.className = 'tag ' + (it.linked ? 'tag-ok' : 'tag-no'); tag.textContent = it.linked ? 'Заявка · отчёт есть' : 'Заявка · отчёта нет'; }
        else { tag.className = 'tag tag-rep'; tag.textContent = 'Отчёт'; }
        m.appendChild(tag);
        m.appendChild(document.createTextNode((it.order_id ? '#' + it.order_id + ', ' : '') + (it.author ? it.author + ', ' : '') + fmtDate(it.created_at)));
        row.appendChild(m); row.appendChild(t);
        row.onclick = function () { choose(it); };
        box.appendChild(row);
      });
    });
  }
  $('rq').oninput = function () { clearTimeout(timer); timer = setTimeout(search, 250); };
  $('rq').onfocus = function () { if (!$('results').children.length) search(); };

  fetch('/api/handoff/prefill?order_id=' + orderId + '&request_id=' + requestId).then(function (r) { return r.json(); }).then(function (d) {
    mark('service', S.service); mark('priority', S.priority);
    var L = $('lawyers');
    if (!d.lawyers.length) { var w = document.createElement('span'); w.className = 'warn'; w.textContent = 'Нет зарегистрированных юристов. Пусть нажмут /start в боте.'; L.appendChild(w); }
    d.lawyers.forEach(function (x) {
      var p = document.createElement('div'); p.className = 'pill'; p.textContent = x.name;
      p.onclick = function () { try { tg.HapticFeedback.selectionChanged(); } catch (e) {} S.lawyer = x.tg_id; L.querySelectorAll('.pill').forEach(function (q) { q.classList.remove('on'); }); p.classList.add('on'); };
      L.appendChild(p);
    });
    if (d.order) {
      $('sub').textContent = 'По заявке на замер #' + d.order.id;
      var o = d.order;
      $('org').value = o.owner && o.name && o.owner !== o.name ? o.owner + ' (' + o.name + ')' : (o.owner || o.name || '');
      $('address').value = o.address || '';
      parseContacts(o.contacts).forEach(function (c) { addContact(c); });
      var rest = String(o.contacts || '').replace(PHONE_RE, '').replace(/@[A-Za-z0-9_]+/g, '').trim();
      $('comment').value = [o.zones ? 'Зоны: ' + o.zones : '', rest && rest.length > 15 ? rest : ''].filter(Boolean).join('\n');
      mark('region', d.order.region); mark('kind', d.order.kind);
      if (d.report) choose(d.report);
      else if (d.order.address) { $('rq').value = d.order.address.split(',').slice(-2).join(' '); search(); }
    } else if (d.request) {
      var F = d.request.f || {};
      $('sub').textContent = 'Заявка от ' + new Date(d.request.created_at).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
      ['org', 'inn', 'address', 'comment'].forEach(function (k) { if (F[k]) $(k).value = F[k]; });
      if (!F.address && F.city) $('address').value = F.city;
      if (F.client || F.phone) addContact({ name: F.client || '', phone: F.phone || '' });
      fillFrom(d.request.text);
      mark('region', F.region === 'МО' || F.region === 'СПб' ? F.region : 'МСК'); mark('kind', F.kind || 'Общепит');
      if (F.region === 'СПб' || F.regions) $('sub').textContent += ' · есть объект в Санкт-Петербурге';
      mark('service', F.service || S.service);
      mark('priority', F.priority || 'обычный');
      if (/Коммент\S*\s+аудитора/i.test(d.request.text)) {
        // отчёт аудитора уже внутри заявки
        choose({ src: 'r', id: d.request.id, text: d.request.text, created_at: d.request.created_at, kind: 'report' });
      } else {
        var qv = F.inn || (F.org || '').replace(/^(ООО|ИП|АО)\s*/i, '').replace(/["«»]/g, '') || (F.address || '').split(',').slice(-2).join(' ');
        if (qv) { $('rq').value = qv; search(); }
      }
      return;
    } else { $('sub').textContent = 'Новый клиент'; mark('region', 'МСК'); mark('kind', 'Общепит'); }
  });

  window.send = async function () {
    if (!S.lawyer) { tg.showAlert('Выберите юриста'); return; }
    if (!$('org').value.trim()) { tg.showAlert('Укажите организацию'); return; }
    var b = $('go'); b.disabled = true; b.textContent = 'Отправляем...';
    try {
      var r = await fetch('/api/handoff', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        order_id: orderId ? parseInt(orderId) : null, request_id: requestId ? parseInt(requestId) : null, lawyer_tg_id: S.lawyer, region: S.region, kind: S.kind, service: S.service, priority: S.priority,
        org: $('org').value.trim(), inn: $('inn').value.trim(), contacts: readContacts(),
        cad_num: $('cad_num').value.trim(), egrn_order: $('egrn_order').checked,
        address: $('address').value.trim(), comment: $('comment').value.trim(),
        report_src: REP ? REP.src : null, report_id: REP ? REP.id : null, audit_text: REP ? REP.text : '',
        tg_user_id: tg.initDataUnsafe && tg.initDataUnsafe.user ? tg.initDataUnsafe.user.id : null }) });
      var j = await r.json(); if (!j.ok) throw new Error(j.error || 'Ошибка');
      b.textContent = '✅ Передано';
      try { tg.HapticFeedback.notificationOccurred('success'); } catch (e) {}
      // Из списка заявок — возвращаемся к списку, иначе закрываем
      var after = requestId ? function () { location.href = '/requests?done=' + encodeURIComponent($('org').value.trim()); } : function () { tg.close(); };
      if (j.warn) tg.showAlert(j.warn, after); else setTimeout(after, requestId ? 700 : 1200);
    } catch (e) { b.disabled = false; b.textContent = 'Передать юристу'; tg.showAlert('Ошибка: ' + e.message); }
  };
}

function handoffPage() { return require('./handoff-page')(); }

function legacyHandoffPage() {
  var css = [
    ':root{--bg:#E8EEF6;--ink:#0E1A2B;--ink2:#5B6B82;--glass:rgba(255,255,255,.56);--glass2:rgba(255,255,255,.74);--edge:rgba(255,255,255,.85);--hair:rgba(14,26,43,.08);--well:rgba(14,26,43,.06);',
    ' --ok:#1FA971;--bad:#E5484D;--accent:#2F6BFF;--o1:#8EC5FF;--o2:#C3B2FF;--o3:#9CEBD3;--shadow:0 10px 30px rgba(30,52,90,.12),0 1px 2px rgba(30,52,90,.06)}',
    '[data-theme=dark]{--bg:#070B16;--ink:#EEF2F8;--ink2:#93A0B5;--glass:rgba(28,36,56,.48);--glass2:rgba(36,46,70,.66);--edge:rgba(255,255,255,.14);--hair:rgba(255,255,255,.08);--well:rgba(255,255,255,.07);',
    ' --ok:#2FB57C;--bad:#FF6369;--accent:#3E6EF2;--o1:#1D4ED8;--o2:#6D28D9;--o3:#0F766E;--shadow:0 12px 34px rgba(0,0,0,.45)}',
    '*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}',
    'html{background:var(--bg)}',
    'body{font:15px/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Segoe UI",Roboto,sans-serif;color:var(--ink);min-height:100vh;padding:0 14px 110px;letter-spacing:-.01em}',
    '.field-bg{position:fixed;inset:-20%;z-index:-1;pointer-events:none;filter:blur(60px);opacity:.75}',
    '[data-theme=dark] .field-bg{opacity:.42}',
    '.field-bg i{position:absolute;border-radius:50%}',
    '.field-bg i:nth-child(1){width:55%;height:45%;left:-5%;top:5%;background:var(--o1)}',
    '.field-bg i:nth-child(2){width:50%;height:45%;right:-5%;top:30%;background:var(--o2)}',
    '.field-bg i:nth-child(3){width:55%;height:40%;left:15%;bottom:0;background:var(--o3)}',
    '.glass{background:var(--glass);-webkit-backdrop-filter:blur(24px) saturate(180%);backdrop-filter:blur(24px) saturate(180%);border:1px solid var(--edge);box-shadow:var(--shadow);position:relative}',
    '.glass:before{content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;background:linear-gradient(180deg,rgba(255,255,255,.35),rgba(255,255,255,0) 38%)}',
    '[data-theme=dark] .glass:before{background:linear-gradient(180deg,rgba(255,255,255,.08),rgba(255,255,255,0) 40%)}',
    '.top{padding:18px 4px 14px}',
    '.back{display:inline-block;margin-top:14px;padding:7px 12px 7px 10px;border-radius:999px;background:var(--glass2);border:1px solid var(--edge);color:var(--accent);font-size:14px;font-weight:600;text-decoration:none}',
    '.back[hidden]{display:none}',
    '.back + .top{padding-top:10px}',
    '.kicker{font-size:13px;color:var(--ink2);font-weight:500}',
    'h1{font-size:28px;line-height:1.1;font-weight:700;letter-spacing:-.025em;margin-top:4px}',
    '.grp{border-radius:22px;margin-bottom:12px;padding:14px 16px 16px}',
    '.grp h2{font-size:16px;font-weight:650;letter-spacing:-.015em;margin-bottom:10px;position:relative}',
    '.f{margin-top:12px}.f:first-of-type{margin-top:0}',
    '.lbl{display:block;font-size:13px;color:var(--ink2);margin-bottom:6px}',
    '.req{color:var(--bad)}',
    'input,textarea{width:100%;font:inherit;font-size:15px;color:var(--ink);background:var(--well);border:1px solid transparent;border-radius:12px;padding:11px 13px;outline:none;-webkit-appearance:none;position:relative}',
    'input::placeholder,textarea::placeholder{color:var(--ink2);opacity:.75}',
    'input:focus,textarea:focus{border-color:var(--accent);background:var(--glass2)}',
    'textarea{resize:vertical;min-height:72px}',
    '.pills{display:flex;flex-wrap:wrap;gap:6px;position:relative}',
    '.pill{padding:8px 13px;border-radius:11px;background:var(--well);font-size:14px;font-weight:550;cursor:pointer;user-select:none;transition:background .18s,color .18s,transform .12s}',
    '.pill:active{transform:scale(.96)}',
    '.pill.on{background:var(--accent);color:#fff}',
    '#lawyers .pill{padding:10px 16px;font-size:15px}',
    '#lawyers .pill.on{background:var(--ok)}',
    '.warn{font-size:13px;color:var(--bad)}',
    // поиск отчёта
    '#rq{padding-left:38px;background-image:radial-gradient(circle at 18px 50%,transparent 5px,var(--ink2) 5.5px,var(--ink2) 7px,transparent 7.5px);background-repeat:no-repeat}',
    '.res{display:block;width:100%;text-align:left;background:var(--well);color:var(--ink);border:0;border-radius:14px;padding:11px 13px;margin-top:6px;font:inherit;cursor:pointer;position:relative}',
    '.res:active{transform:scale(.99)}',
    '.res-t{font-size:14px;line-height:1.35}',
    '.res-m{display:flex;align-items:center;gap:8px;margin:0 0 5px;font-size:12px;color:var(--ink2)}',
    '.tag{font-size:11.5px;font-weight:650;padding:2px 8px;border-radius:7px}',
    '.tag-rep{background:color-mix(in srgb,var(--ok) 18%,transparent);color:var(--ok)}',
    '.tag-ok{background:color-mix(in srgb,var(--accent) 18%,transparent);color:var(--accent)}',
    '.tag-no{background:color-mix(in srgb,var(--bad) 16%,transparent);color:var(--bad)}',
    '.empty{font-size:13px;color:var(--ink2);padding:10px 2px}',
    '.chosen{background:var(--glass2);border:1px solid color-mix(in srgb,var(--ok) 55%,var(--edge));border-radius:16px;padding:12px 14px;position:relative}',
    '.chosen:before{content:"";position:absolute;left:0;top:12px;bottom:12px;width:3px;border-radius:2px;background:var(--ok)}',
    '.chosen-t{font-size:14px;line-height:1.45;white-space:pre-wrap;max-height:180px;overflow:auto;padding-right:30px}',
    '.chosen-m{font-size:12.5px;color:var(--ok);margin-top:8px;font-weight:600}',
    '.chosen-m.no{color:var(--bad)}',
    '#chosen-x,.c-x{position:absolute;width:26px;height:26px;border-radius:13px;border:0;background:var(--well);color:var(--ink2);font-size:12px;cursor:pointer;z-index:1}',
    '#chosen-x{top:10px;right:10px}',
    // контакты
    '.ct{display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:8px;border-radius:16px;background:var(--well);margin-bottom:8px;position:relative}',
    '.ct input{padding:10px 12px;font-size:14px;background:var(--glass2)}',
    '.ct .c-name{grid-column:1/-1;padding-right:40px;font-weight:600}',
    '.c-x{top:13px;right:13px}',
    '.egrn{display:flex;align-items:center;gap:8px;margin-top:8px;font-size:13.5px;color:var(--ink2)}.egrn input{width:18px;height:18px;padding:0;accent-color:var(--accent)}',
    '.addc{width:100%;padding:11px;border-radius:14px;border:1.5px dashed color-mix(in srgb,var(--accent) 45%,transparent);background:none;color:var(--accent);font:inherit;font-size:14px;font-weight:600;cursor:pointer}',
    // нижняя панель
    '.dock{position:fixed;left:12px;right:12px;bottom:max(12px,env(safe-area-inset-bottom));z-index:6;border-radius:999px;padding:7px;background:var(--glass2)}',
    '.btn{width:100%;padding:14px;border:0;border-radius:999px;background:var(--accent);color:#fff;font:inherit;font-size:16px;font-weight:650;cursor:pointer;position:relative}',
    '.btn:disabled{opacity:.6}',
    'button:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}',
    '@media (prefers-reduced-motion:reduce){*{transition:none!important}}'
  ].join('\n');

  function seg(g, opts) {
    return '<div class="pills" data-g="' + g + '">' + opts.map(function (o) { return '<div class="pill" data-v="' + o[0] + '">' + o[1] + '</div>'; }).join('') + '</div>';
  }

  return '<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">' +
    '<title>Передать юристу</title><script src="https://telegram.org/js/telegram-web-app.js"></script><script src="/auth.js"></script>' +
    '<style>' + css + '</style></head><body>' +
    '<div class="field-bg" aria-hidden="true"><i></i><i></i><i></i></div>' +
    '<a id="back" class="back" href="/requests" hidden>‹ К списку заявок</a>' +
    '<header class="top"><div class="kicker" id="sub">Загрузка…</div><h1>Передать юристу</h1></header>' +

    '<section class="glass grp"><h2>Отчёт аудитора</h2>' +
    '<input id="rq" type="search" autocomplete="off" placeholder="Адрес, название, ИНН или #номер">' +
    '<div id="chosen" class="chosen" hidden><button id="chosen-x" type="button" aria-label="Убрать отчёт">✕</button><div id="chosen-text" class="chosen-t"></div><div id="chosen-meta" class="chosen-m"></div></div>' +
    '<div id="results"></div></section>' +

    '<section class="glass grp"><h2>Клиент</h2>' +
    '<div class="f"><label class="lbl" for="org">Организация <span class="req">*</span></label><input id="org" placeholder="ООО «Название»"></div>' +
    '<div class="f"><label class="lbl" for="inn">ИНН</label><input id="inn" inputmode="numeric" placeholder="10 или 12 цифр"></div>' +
    '<div class="f"><label class="lbl" for="cad_num">Кадастровый номер</label><input id="cad_num" inputmode="decimal" placeholder="77:17:0120316:38939">' +
    '<label class="egrn"><input type="checkbox" id="egrn_order"> Заказать выписку ЕГРН, если её ещё нет (готовая приложится сама)</label></div>' +
    '<div class="f"><label class="lbl" for="address">Адрес</label><textarea id="address" rows="2" style="min-height:56px"></textarea></div>' +
    '<div class="f"><span class="lbl">Контакты</span><div id="contacts"></div>' +
    '<button type="button" id="add-contact" class="addc">+ Добавить контакт</button></div>' +
    '</section>' +

    '<section class="glass grp"><h2>Лицензия</h2>' +
    '<div class="f"><span class="lbl">Регион</span>' + seg('region', [['МСК', 'Москва'], ['МО', 'Подмосковье'], ['СПб', 'Санкт-Петербург']]) + '</div>' +
    '<div class="f"><span class="lbl">Вид объекта</span>' + seg('kind', [['Общепит', 'Общепит'], ['Магазин', 'Магазин'], ['Табак', 'Табак']]) + '</div>' +
    '<div class="f"><span class="lbl">Услуга</span>' + seg('service', [['Получение', 'Получение'], ['Продление', 'Продление'], ['Переоформление', 'Переоформление']]) + '</div>' +
    '<div class="f"><span class="lbl">Приоритет</span>' + seg('priority', [['обычный', 'Обычный'], ['🔥 горящий', 'Горящий']]) + '</div>' +
    '</section>' +

    '<section class="glass grp"><h2>Кому передать</h2>' +
    '<div class="f"><span class="lbl">Юрист <span class="req">*</span></span><div class="pills" id="lawyers"></div></div>' +
    '<div class="f"><label class="lbl" for="comment">Комментарий для юриста</label><textarea id="comment" placeholder="Что важно знать: сроки, особенности, договорённости"></textarea></div>' +
    '</section>' +

    '<div class="dock glass"><button class="btn" id="go" type="button" onclick="send()">Передать юристу</button></div>' +
    '<script>(' + handoffClient.toString() + ')();</script></body></html>';
}

// Клиентский код чек-листа (Liquid Glass). Выполняется в браузере.
function checklistClient() {
  var tg = window.Telegram && window.Telegram.WebApp;
  if (tg && tg.ready) { tg.ready(); tg.expand(); }
  var scheme = (tg && tg.colorScheme) || (window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = scheme;
  if (tg && tg.setHeaderColor) { try { tg.setHeaderColor(scheme === 'dark' ? '#070B16' : '#E8EEF6'); tg.setBackgroundColor(scheme === 'dark' ? '#070B16' : '#E8EEF6'); } catch (e) {} }

  var CFG = window.__CFG;
  var L = CFG.list, D = CFG.data || {}, CASE = CFG.caseInfo;
  var noteBase = D._comment || '', noteConflict = null, checklistConflict = false;
  var checklistRevision = Number(CASE.revision) || 0;
  var OPEN = {};
  var ME = (tg && tg.initDataUnsafe && tg.initDataUnsafe.user)
    ? [tg.initDataUnsafe.user.first_name, tg.initDataUnsafe.user.last_name].filter(Boolean).join(' ')
    : CASE.lawyer;
  var root = document.getElementById('list');
  var REM = null; // напоминания по клиенту (с сервера)
  var REM_LOAD = 0, REM_ERROR = false;
  var REM_DRAFT = { text: '', date: null, deadline: '' }, REM_PENDING = null, REM_ATTEMPT = null;
  var reminderDraftKey = 'zamery_reminder_' + CASE.id + '_' + String(CFG.viewer || '');
  var reminderUUID = /^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
  try {
    var reminderBackup = JSON.parse(localStorage.getItem(reminderDraftKey) || 'null');
    if (reminderBackup && typeof reminderBackup.draft?.text === 'string' && reminderBackup.draft.text.length <= 300 &&
        (reminderBackup.draft.date === null || typeof reminderBackup.draft.date === 'string' && /^(?:\d{4}-\d{2}-\d{2})?$/.test(reminderBackup.draft.date)) &&
        (reminderBackup.draft.deadline == null || typeof reminderBackup.draft.deadline === 'string' && /^(?:\d{4}-\d{2}-\d{2})?$/.test(reminderBackup.draft.deadline)))
      REM_DRAFT = { text: reminderBackup.draft.text, date: reminderBackup.draft.date, deadline: reminderBackup.draft.deadline || '' };
    var remembered = reminderBackup?.attempt, original = remembered?.body;
    if (original && Number(original.case_id) === Number(CASE.id) && typeof original.request_id === 'string' && reminderUUID.test(original.request_id) &&
        typeof original.text === 'string' && original.text.length > 0 && original.text.length <= 300 && typeof original.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(original.date) &&
        (original.deadline == null || typeof original.deadline === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(original.deadline))) {
      REM_ATTEMPT = { body: { case_id: CASE.id, request_id: original.request_id, text: original.text, date: original.date }, uncertain: remembered.uncertain === true };
      if (original.deadline) REM_ATTEMPT.body.deadline = original.deadline;
    }
  } catch (_) {}
  function backupReminder() {
    try { if (REM_ATTEMPT || REM_DRAFT.text || REM_DRAFT.deadline) localStorage.setItem(reminderDraftKey,JSON.stringify({draft:REM_DRAFT,attempt:REM_ATTEMPT})); else localStorage.removeItem(reminderDraftKey); } catch (_) {}
  }
  var DECISION_DELIVERY = null;
  var REM_PRESETS = [
    ['Проверить регистрацию договора аренды в Росреестре', 7],
    ['Уточнить у клиента готовность ремонта', 3],
    ['Выездная оценка завтра: доверенность и памятка клиенту', 1],
    ['Проверить, подписал ли клиент документы', 1]
  ];
  function isoPlus(days) { var d = new Date(mskToday() + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); }
  function reminderStatusLabel(status, sent, date) {
    if (!status) return sent ? 'доставка подтверждена' : date > mskToday() ? 'запланировано на 9:00 МСК' : 'ожидает отправки';
    var nextDate = status.nextAt && new Date(status.nextAt);
    var next = nextDate ? (new Date(nextDate.getTime()+3*3600000).toISOString().slice(0,10) === mskToday() ? '' : nextDate.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', timeZone: 'Europe/Moscow' })+' ') + 'в ' + nextDate.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' }) + ' МСК' : '';
    if (status.state === 'confirmed') return 'доставка подтверждена';
    if (status.state === 'paused') return 'Клиент в архиве. Напоминание приостановлено до возвращения в работу.';
    if (status.state === 'no_recipient') return 'Нет доступного получателя. Проверьте назначенного юриста и его доступ; проверим снова.';
    if (status.state === 'recipient_check_failed') return 'Не удалось проверить доступ получателя; повторим проверку.';
    if (status.state === 'unknown') return 'Доставка не подтверждена' + (next ? '; повтор ' + next : '; ожидает повтора') + '. Возможно повторное сообщение.';
    if (status.state === 'partial') return 'Доставлено ' + status.confirmed + ' из ' + status.total + (next ? '; повтор ' + next : '; ожидает отправки');
    if (status.state === 'retrying') return 'Не удалось отправить' + (next ? '; повтор ' + next : '; ожидает повтора');
    if (status.state === 'sending') return 'отправляю…';
    return status.state === 'scheduled' ? 'запланировано на 9:00 МСК' : 'ожидает отправки';
  }
  function loadReminders(background) {
    var generation = ++REM_LOAD;
    function current() { return generation === REM_LOAD && (background !== true || canRefresh()); }
    if (REM_ERROR && background !== true) { REM_ERROR = false; render(); }
    return checklistRequest('/api/checklist/reminders?case_id=' + CASE.id, {}, function (r) { return r.json(); })
      .then(function (j) {
        if (!current()) return;
        if (!j || !j.ok || !Array.isArray(j.items)) throw new Error('reminders');
        // Keep a pending edit only while its original compare-and-swap
        // baseline and the employee's editing permission are unchanged.
        var previous = new Map((REM || []).map(item => [item.id, item]));
        for (const item of j.items) {
          const old = previous.get(item.id);
          if (item.canEditDeadline && old && old.date === item.date && old.deadline === item.deadline && deadlineDrafts.has(old))
            deadlineDrafts.set(item, deadlineDrafts.get(old));
        }
        REM_ERROR = false; REM = j.items; DECISION_DELIVERY = j.decisionDeliveryStatus || null; render();
      }).catch(function () { if (current() && !REM_ERROR) { REM_ERROR = true; render(); } });
  }

  var deadlineDrafts = new WeakMap();
  function deadlineEditor(r) {
    if (r.savingDeadline) return el('div', 'meta', 'Сохраняю срок…');
    var box = el('details', 'remedit');
    box.appendChild(el('summary', '', r.deadline ? 'Изменить срок' : 'Указать срок'));
    var label = el('label', 'cap');
    label.appendChild(el('span', '', 'Выполнить до'));
    var date = el('input', 'inp'); date.type = 'date'; date.min = r.date; date.value = r.deadline || '';
    var draft = deadlineDrafts.get(r);
    if (draft) { date.value = draft.value; box.open = draft.open; }
    date.oninput = date.onchange = function () {
      draft = { value: date.value, open: box.open };
      deadlineDrafts.set(r, draft);
    };
    box.ontoggle = function () { if (draft) draft.open = box.open; };
    label.appendChild(date); box.appendChild(label);
    box.appendChild(el('div', 'meta', 'Дата напоминания сохранится. Повторного сообщения не будет.'));
    var save = el('button', 'sign', 'Сохранить срок'), remove = el('button', 'remclear', 'Убрать срок');
    save.type = remove.type = 'button';
    box.appendChild(save);
    if (r.deadline) box.appendChild(remove);
    function update(value) {
      if (r.savingDeadline) return;
      if (value !== null && (!value || value < r.date || date.validity.badInput)) {
        date.focus(); alertMsg('Укажите срок выполнения не раньше напоминания.'); return;
      }
      var body = {action:'deadline', case_id:Number(CASE.id), id:Number(r.id), expectedDeadline:r.deadline || null, deadline:value};
      r.savingDeadline = true;
      date.disabled = save.disabled = remove.disabled = true; save.textContent = 'Сохраняю…';
      checklistRequest('/api/checklist/reminders', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) },
        async function (response) { return {status:response.status, result:await response.json()}; })
        .then(function (ack) {
          if (ack.status !== 200 || ack.result?.ok !== true || ack.result.id !== body.id || ack.result.deadline !== value) {
            throw Object.assign(new Error('deadline'), { status:ack.status });
          }
          ++REM_LOAD;
          deadlineDrafts.delete(r);
          var current = REM.find(function (item) { return item.id === r.id; });
          if (current) { current.deadline = value; current.savingDeadline = false; }
          haptic('ok'); render();
        }).catch(function (error) {
          r.savingDeadline = false;
          if (error.status === 409 || error.status === 403) deadlineDrafts.delete(r);
          render();
          alertMsg(error.status === 409 ? 'Срок уже изменён. Проверьте актуальную дату в списке.' :
            error.status === 403 ? 'Изменение срока недоступно. Обновите чек-лист.' :
            'Изменение не подтверждено. Проверьте актуальную дату в списке.');
          loadReminders();
        });
    }
    save.onclick = function () { update(date.value); };
    remove.onclick = function () { update(null); };
    return box;
  }

  function haptic(kind) {
    try {
      if (!tg || !tg.HapticFeedback) return;
      if (kind === 'warn') tg.HapticFeedback.notificationOccurred('warning');
      else if (kind === 'ok') tg.HapticFeedback.notificationOccurred('success');
      else tg.HapticFeedback.selectionChanged();
    } catch (e) {}
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function today() { var d = new Date(); return ('0' + d.getDate()).slice(-2) + '.' + ('0' + (d.getMonth() + 1)).slice(-2) + '.' + d.getFullYear(); }

  function visible(it) {
    if (!it.when) return true;
    return Object.keys(it.when).every(function (key) {
      if (key === 'svc') return CASE.service === it.when.svc;
      return (D[key] === undefined && !it.strict) || D[key] === it.when[key];
    });
  }
  function termMonths(v) {
    if (!v || !v.from || !v.to) return null;
    var a = new Date(v.from), b = new Date(v.to);
    return (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth()) + (b.getDate() >= a.getDate() ? 0 : -1);
  }
  function resolved(it) {
    var v = D[it.id];
    if (it.t === 'k' || it.t === 'flag') return !!(v && v.s);
    if (it.t === 'term') return !!(v && v.from && v.to);
    if (it.t === 'sig') return !!(v && v.at);
    if (it.t === 'docs') return !!(v && v.m && it.o.every(function (x) { return v.m[x]; }));
    return v !== undefined && v !== '';
  }
  function isProblem(it) {
    var v = D[it.id];
    if (it.t === 'k') return !!(v && v.s === 'bad');
    if (it.t === 'flag') return !!(v && v.s === 'yes');
    if (it.t === 'docs') return !!(v && ((v.m && it.o.some(function (x) { return v.m[x] === 'bad'; })) || String(v.other || '').trim()));
    if (it.t === 'term') { var m = termMonths(v); return m != null && m < 12; }
    return false;
  }
  function allItems() {
    var out = [];
    L.passport.forEach(function (it) { if (visible(it)) out.push(it); });
    L.sections.forEach(function (s) { s.i.forEach(function (it) { if (visible(it)) out.push(it); }); });
    return out;
  }

  // ── Элементы управления ───────────────────────────────
  function segmented(opts, cur, onPick, tone) {
    var w = el('div', 'seg' + (tone ? ' ' + tone : ''));
    opts.forEach(function (o) {
      var val = typeof o === 'string' ? o : o[0];
      var label = typeof o === 'string' ? o : o[1];
      var b = el('button', 'sg' + (cur === val ? ' on' : '') + (typeof o === 'string' ? '' : ' v-' + val), label);
      b.type = 'button';
      b.onclick = function () { onPick(cur === val ? undefined : val); };
      w.appendChild(b);
    });
    return w;
  }

  // ── Отрисовка ─────────────────────────────────────────
  function render(y = window.scrollY) {
    root.innerHTML = '';

    // ⏰ Напоминания — в 9:00 по Москве в личку
    var rg = group('rem', '⏰ Напоминания' + (REM && REM.length ? ' (' + REM.length + ')' : ''), null);
    var caseReadOnly = CASE.archived || D._stage === 'Архив';
    if (REM_ERROR) {
      rg.body.appendChild(el('div', 'row meta', 'Не удалось обновить напоминания.'));
      var retryReminders = el('button', 'sign', 'Загрузить ещё раз');
      retryReminders.type = 'button'; retryReminders.onclick = loadReminders;
      rg.body.appendChild(retryReminders);
    }
    if (REM === null) { if (!REM_ERROR) rg.body.appendChild(el('div', 'row meta', 'Загружаю…')); }
    else {
      if (DECISION_DELIVERY) rg.body.appendChild(el('div', 'row meta', 'Проверить решение · ' + reminderStatusLabel(DECISION_DELIVERY)));
      REM.forEach(function (r) {
        var late = !caseReadOnly && r.deadline && r.deadline < mskToday();
        var row = el('div', 'row remrow' + (late ? ' due' : ''));
        var tx = el('div', 'line');
        tx.appendChild(el('div', 'lbl', r.text));
        tx.appendChild(el('div', late ? 'meta warn' : 'meta', r.deadline
          ? 'Выполнить до ' + ruDate(r.deadline) + (late ? ' · просрочено' : !caseReadOnly && r.deadline === mskToday() ? ' · сегодня' : '')
          : 'Без срока выполнения'));
        tx.appendChild(el('div', 'meta', 'Напоминание на ' + ruDate(r.date) + ' · ' + reminderStatusLabel(r.deliveryStatus, r.sent, r.date) + (r.by ? ' · ' + r.by : '')));
        row.appendChild(tx);
        rg.body.appendChild(row);
        if (caseReadOnly) return;
        if (r.canEditDeadline) tx.appendChild(deadlineEditor(r));
        var x = el('button', 'remx', '✓'); x.type = 'button'; x.title = 'Сделано — убрать';
        x.onclick = function () {
          x.disabled = true;
          fetch('/api/checklist/reminders/done', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: r.id }) })
            .then(function (q) { return q.json(); }).then(function (j) { if (j.ok) { ++REM_LOAD; REM = REM.filter(function (z) { return z.id !== r.id; }); haptic('ok'); render(); } else { x.disabled = false; alertMsg(j.error || 'Ошибка'); } })
            .catch(function () { x.disabled = false; alertMsg('Нет связи'); });
        };
        row.appendChild(x);
      });
      if (!caseReadOnly) renderReminderEditor(rg);
    }
    root.appendChild(rg.box);

    function renderReminderEditor(rg) {
      var add = el('div', 'row col');
      if (REM_DRAFT.date === null) REM_DRAFT.date = isoPlus(1);
      var chips = el('div', 'seg wrap');
      var txt = el('input', 'inp'); txt.placeholder = 'О чём напомнить'; txt.maxLength = 300; txt.value = REM_DRAFT.text;
      var dt = el('input', 'inp'); dt.type = 'date'; dt.min = mskToday(); dt.value = REM_DRAFT.date;
      var end = el('input', 'inp'); end.type = 'date'; end.min = dt.value; end.value = REM_DRAFT.deadline;
      var draftHint = el('div', 'meta remdraft');
      function sameReminder(body) {
        return REM_DRAFT.text.trim() === body.text && REM_DRAFT.date === body.date && REM_DRAFT.deadline === (body.deadline || '');
      }
      function showReminderDraft() {
        end.min = dt.value;
        var newer = REM_PENDING && !sameReminder(REM_PENDING);
        draftHint.textContent = REM_ATTEMPT && !REM_PENDING ? 'Сохранение прежнего напоминания не подтверждено. Проверьте его без повторного создания; новый текст останется в форме.'
          : end.value && end.value < dt.value ? 'Укажите срок выполнения не раньше напоминания.'
          : newer || !REM_PENDING && REM_DRAFT.text.trim() ? 'Напоминание ещё не сохранено.' : REM_PENDING ? 'Сохраняю напоминание…' : '';
      }
      txt.oninput = function () { REM_DRAFT.text = txt.value; backupReminder(); showReminderDraft(); };
      dt.oninput = dt.onchange = function () { REM_DRAFT.date = dt.value; backupReminder(); showReminderDraft(); };
      end.oninput = end.onchange = function () { REM_DRAFT.deadline = end.value; backupReminder(); showReminderDraft(); };
      showReminderDraft();
      REM_PRESETS.forEach(function (pr) {
        var b = el('button', 'sg', pr[0].replace(/^(Проверить|Уточнить у клиента) /, '').replace(/:.*$/, '')); b.type = 'button';
        b.onclick = function () { txt.value = REM_DRAFT.text = pr[0]; dt.value = REM_DRAFT.date = isoPlus(pr[1]); backupReminder(); showReminderDraft(); haptic(); };
        chips.appendChild(b);
      });
      add.appendChild(chips);
      add.appendChild(txt);
      var two = el('div', 'two remdates');
      var remindLabel = el('label', 'cap remadd'), deadlineLabel = el('label', 'cap');
      remindLabel.appendChild(el('span', '', 'Напомнить')); remindLabel.appendChild(dt);
      deadlineLabel.appendChild(el('span', '', 'Выполнить до')); deadlineLabel.appendChild(end);
      two.appendChild(remindLabel); two.appendChild(deadlineLabel);
      add.appendChild(two);
      add.appendChild(el('div', 'meta', 'Срок можно оставить пустым. Тогда задача не станет просроченной.'));
      add.appendChild(draftHint);
      var go = el('button', 'sign', REM_PENDING ? 'Сохраняю…' : REM_ATTEMPT ? 'Проверить сохранение' : '+ Напомнить'); go.type = 'button'; go.disabled = !!REM_PENDING;
      go.onclick = function () {
        if (REM_PENDING) return;
        if (!REM_ATTEMPT) {
          if (!txt.value.trim()) { txt.focus(); return; }
          if (!dt.value) { dt.focus(); return; }
          if (end.validity.badInput || end.value && end.value < dt.value) { end.focus(); showReminderDraft(); return; }
          var random = window.crypto;
          if (!random?.getRandomValues) { alertMsg('Не удалось подготовить сохранение. Скопируйте текст и обновите форму.'); return; }
          var uuid = random.randomUUID ? random.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g,function(c){return (Number(c)^random.getRandomValues(new Uint8Array(1))[0]&15>>Number(c)/4).toString(16);});
          REM_ATTEMPT = { body: { case_id: CASE.id, date: dt.value, text: txt.value.trim(), request_id: uuid }, uncertain: false };
          if (end.value) REM_ATTEMPT.body.deadline = end.value;
        }
        var posted = REM_ATTEMPT.body;
        REM_PENDING = posted; backupReminder(); go.disabled = true; go.textContent = 'Сохраняю…'; showReminderDraft();
        checklistRequest('/api/checklist/reminders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(posted) }, async function(q) { return {status:q.status,body:await q.json()}; })
          .then(function (response) {
            var j = response.body;
            if (!j?.ok) throw Object.assign(new Error(j?.error || 'Ошибка'),{definite:response.status>=400&&response.status<500&&j?.code!=='REMINDER_REQUEST_CHANGED'});
            if (!['number','string'].includes(typeof j.id) || !/^[1-9]\d*$/.test(String(j.id)) || !Number.isSafeInteger(Number(j.id)) || Number(j.id)>2147483647) throw new Error('Не удалось проверить номер сохранённого напоминания.');
            ++REM_LOAD; REM_PENDING = null; REM_ATTEMPT = null;
            if (j.done !== true && !REM.some(function(r){return Number(r.id)===Number(j.id);})) REM.push({ id: Number(j.id), date: posted.date, deadline: j.deadline || null, canEditDeadline:true, text: posted.text, by: ME, sent: false });
            if (sameReminder(posted)) REM_DRAFT = { text: '', date: isoPlus(1), deadline: '' };
            backupReminder();
            REM.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id; });
            haptic('ok'); render();
          })
          .catch(function (e) {
            REM_PENDING = null;
            if (REM_ATTEMPT) { if (e.definite && !REM_ATTEMPT.uncertain) REM_ATTEMPT = null; else REM_ATTEMPT.uncertain = true; }
            backupReminder(); render(); alertMsg(REM_ATTEMPT ? 'Сохранение не подтверждено. Нажмите «Проверить сохранение»: исходное напоминание не создастся повторно. ' + e.message : 'Не сохранилось: ' + e.message);
          });
      };
      add.appendChild(go);
      add.appendChild(el('div', 'meta', 'Бот напомнит вам и юристу клиента в личных сообщениях с 9:00 по Москве.'));
      rg.body.appendChild(add);
    }

    var stage = group('stage', 'Этап', null);
    var st = el('div', 'row col');
    if (CASE.archived || D._stage === 'Архив') st.appendChild(el('div', 'lbl', 'Архив'));
    else st.appendChild(segmented(CFG.stages, D._stage || CFG.stages[0], function (v) {
      if (v === 'Архив') {
        if (st.querySelector('#archive-prompt')) return;
        var prompt = el('div', 'archive-prompt'); prompt.id = 'archive-prompt';
        prompt.appendChild(el('p', '', 'Убрать клиента в архив? Напоминания остановятся, документы и ответы сохранятся.'));
        var yes = el('button', 'sign', 'Убрать в архив'), no = el('button', 'pbtn', 'Отмена');
        yes.type = no.type = 'button';
        no.onclick = function () { prompt.remove(); };
        yes.onclick = function () {
          if (REM_PENDING || REM_ATTEMPT) { alertMsg('Сначала проверьте сохранение напоминания.'); return; }
          D._stage = 'Архив'; render(); changed(); flush();
        };
        prompt.appendChild(yes); prompt.appendChild(no); st.appendChild(prompt); no.focus();
        return;
      }
      D._stage = v || CFG.stages[0];
      if (D._stage === 'Подано' && !D._submittedOn) { D._submittedOn = mskToday(); }
      if (D._submittedOn) D._decisionDue = addWorkdays(D._submittedOn, decisionDays(CASE.region));
      haptic(); render(); changed();
    }, 'wrap'));
    stage.body.appendChild(st);
    // Срок решения после подачи
    if (D._submittedOn && (D._stage === 'Подано' || D._stage === 'Выездная проверка')) {
      var dl = el('div', 'row col deadline');
      var lab = el('label', 'cap'); lab.appendChild(el('span', null, 'Дата подачи'));
      var din = el('input', 'inp'); din.type = 'date'; din.value = D._submittedOn; din.max = mskToday();
      din.onchange = function () {
        if (!din.value) return;
        D._submittedOn = din.value; D._decisionDue = addWorkdays(din.value, decisionDays(CASE.region));
        render(); changed();
      };
      lab.appendChild(din); dl.appendChild(lab);
      var due = D._decisionDue || addWorkdays(D._submittedOn, decisionDays(CASE.region));
      var today = mskToday(), left = workdaysBetween(today, due), late = workdaysBetween(due, today);
      var info = due > today ? 'через ' + left + ' раб. ' + (left === 1 ? 'день' : left < 5 ? 'дня' : 'дней')
        : due === today ? 'сегодня' : 'просрочено на ' + late + ' раб. ' + (late === 1 ? 'день' : late < 5 ? 'дня' : 'дней');
      var m = el('div', 'meta' + (due <= today ? ' warn' : ''), 'Решение ожидается до ' + ruDate(due) + ' — ' + info + ' (' + decisionDays(CASE.region) + ' раб. дней, ' + ({ 'МО': 'Подмосковье', 'СПб': 'Санкт-Петербург' }[CASE.region] || 'Москва') + '). ' + (due > today ? 'В день срока бот напомнит.' : 'Бот напоминает каждое утро, пока не будет «Решение получено».'));
      dl.appendChild(m);
      stage.body.appendChild(dl);
    }
    root.appendChild(stage.box);

    var pass = group('passport', 'Паспорт объекта', L.passport.filter(visible));
    L.passport.forEach(function (it) {
      if (!visible(it)) return;
      var r = el('div', 'row col');
      r.appendChild(el('div', 'lbl', it.l));
      r.appendChild(segmented(it.o, D[it.id], function (v) { D[it.id] = v; haptic(); render(); changed(); }));
      pass.body.appendChild(r);
    });
    root.appendChild(pass.box);

    L.sections.forEach(function (s, si) {
      var items = s.i.filter(visible);
      if (!items.length) return;
      var g = group('s' + si, s.t, items, s.red, s.skip && !caseReadOnly ? { mode: s.skip, label: s.skipLabel, items: items } : null);
      items.forEach(function (it) { g.body.appendChild(renderItem(it)); });
      root.appendChild(g.box);
    });
    var cm = el('section', 'glass grp');
    var ch = el('div', 'gh'); ch.appendChild(el('span', 'gt', 'Комментарий')); cm.appendChild(ch);
    var cb = el('div', 'gb'); var cr = el('div', 'row col');
    var ta = el('textarea', 'note plain'); ta.rows = 3; ta.placeholder = 'Заметки юриста по клиенту';
    ta.id = 'lawyer-note';
    ta.value = D._comment || '';
    ta.oninput = function () { D._comment = ta.value; changed(); };
    cr.appendChild(ta); cb.appendChild(cr); cm.appendChild(cb);
    root.appendChild(cm);
    if (caseReadOnly) {
      root.querySelectorAll('input, textarea').forEach(function (field) { field.readOnly = true; });
      root.querySelectorAll('button:not(.gh)').forEach(function (button) { button.disabled = true; });
    }

    window.scrollTo(0, y);
    summary();
  }
  function alertMsg(m) { if (tg && tg.showAlert) tg.showAlert(m); else alert(m); }

  function group(key, title, items, red, skip) {
    var box = el('section', 'glass grp' + (red ? ' red' : ''));
    box.id = 'g-' + key;
    var head = el('button', 'gh');
    head.type = 'button';
    var t = el('span', 'gt', title);
    head.appendChild(t);
    if (items) {
      var done = items.filter(resolved).length;
      var probs = items.filter(isProblem).length;
      var cnt = el('span', 'gc' + (done === items.length ? ' full' : ''), done + '/' + items.length);
      if (probs) head.appendChild(el('span', 'gp', String(probs)));
      head.appendChild(cnt);
    }
    if (skip) {
      var sk = el('span', 'skip', skip.label || 'Пропустить');
      sk.setAttribute('role', 'button');
      sk.onclick = function (e) {
        e.stopPropagation();
        skip.items.forEach(function (it) {
          if (it.t === 'flag' && !(D[it.id] && D[it.id].s)) D[it.id] = { s: 'no', c: '', by: ME, at: today() };
          if (it.t === 'k' && !(D[it.id] && D[it.id].s)) D[it.id] = { s: skip.mode === 'no' ? 'ok' : 'na', c: '', by: ME, at: today() };
          if (it.t === 'docs') {
            D[it.id] = D[it.id] || {}; D[it.id].m = Object.assign({}, D[it.id].m || {});
            it.o.forEach(function (doc) { if (!D[it.id].m[doc]) D[it.id].m[doc] = 'ok'; });
            D[it.id].by = ME; D[it.id].at = today();
          }
        });
        OPEN[key] = false; haptic('ok'); render(); changed();
      };
      if (!items.every(resolved)) head.appendChild(sk);
    }
    var chev = el('span', 'chev');
    head.appendChild(chev);
    var body = el('div', 'gb');
    var isOpen = OPEN[key] !== undefined ? OPEN[key] : !(items && items.length && items.every(resolved) && !items.some(isProblem));
    if (!isOpen) box.classList.add('closed');
    head.onclick = function () { OPEN[key] = box.classList.contains('closed'); box.classList.toggle('closed'); haptic(); };
    box.appendChild(head); box.appendChild(body);
    return { box: box, body: body };
  }

  function renderItem(it) {
    var v = D[it.id];
    var w = el('div', 'row');
    var line = el('div', 'line');
    line.appendChild(el('div', 'lbl', it.l));
    w.appendChild(line);
    function redraw() { var n = renderItem(it); w.replaceWith(n); changed(); }

    if (it.t === 'k') {
      var cur = v && v.s;
      if (cur) w.classList.add('st-' + cur);
      w.appendChild(segmented([['ok', 'Ок'], ['bad', 'Проблема'], ['na', 'Н/П']], cur, function (x) {
        D[it.id] = x ? { s: x, c: (v && v.c) || '', by: ME, at: today() } : undefined;
        haptic(x === 'bad' ? 'warn' : null); redraw();
      }, 'tri'));
      if (cur === 'bad') w.appendChild(note(it, 'Что не так?'));
      if (cur && v.by) w.appendChild(el('div', 'meta', v.by + ', ' + v.at));
    }

    if (it.t === 'flag') {
      var fs = v && v.s;
      if (fs) w.classList.add(fs === 'yes' ? 'st-bad' : 'st-ok');
      w.appendChild(segmented([['no', 'Нет'], ['yes', 'Есть']], fs, function (x) {
        D[it.id] = x ? { s: x, c: (v && v.c) || '', by: ME, at: today() } : undefined;
        haptic(x === 'yes' ? 'warn' : null); redraw();
      }, 'tri flagseg'));
      if (fs === 'yes') w.appendChild(note(it, 'Номер записи, дата, кем наложено'));
    }

    if (it.t === 'docs') {
      w.classList.add('col');
      var dv = v || {}, mark = dv.m || {};
      var missing = it.o.filter(function (doc) { return mark[doc] === 'bad'; });
      var answered = it.o.filter(function (doc) { return mark[doc]; }).length;
      if (missing.length) w.classList.add('st-bad'); else if (answered === it.o.length) w.classList.add('st-ok');
      var list = el('div', 'doclist');
      it.o.forEach(function (doc) {
        var dr = el('div', 'docrow' + (mark[doc] === 'bad' ? ' lack' : ''));
        dr.appendChild(el('div', 'docname', doc));
        dr.appendChild(segmented([['ok', 'Есть'], ['bad', 'Нет']], mark[doc], function (x) {
          D[it.id] = D[it.id] || {}; D[it.id].m = Object.assign({}, D[it.id].m || {});
          if (x) D[it.id].m[doc] = x; else delete D[it.id].m[doc];
          D[it.id].by = ME; D[it.id].at = today();
          haptic(x === 'bad' ? 'warn' : null); redraw();
        }, 'tri'));
        list.appendChild(dr);
      });
      w.appendChild(list);
      var other = el('input', 'inp'); other.placeholder = 'Ещё не хватает (через запятую)'; other.value = dv.other || '';
      other.oninput = function () { D[it.id] = D[it.id] || {}; D[it.id].other = other.value; changed(); };
      other.onchange = function () { redraw(); };
      w.appendChild(other);
      var extra = String(dv.other || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
      if (missing.length || extra.length) {
        var req = el('button', 'sign reqbtn', dv.reqAt ? 'Запрошено ' + dv.reqAt + ' — запросить ещё раз' : 'Запросить недостающие (' + (missing.length + extra.length) + ')'); req.type = 'button';
        req.onclick = async function () {
          req.disabled = true; req.textContent = 'Отправляю…';
          try {
            var r = await fetch('/api/checklist/request', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ case_id: CASE.id, missing: missing.concat(extra), by: ME }) });
            var j = await r.json();
            if (!j.ok) throw new Error(j.error || 'Ошибка');
            D[it.id].reqAt = today(); haptic('ok'); redraw();
            alertMsg('Запрос отправлен в чат «Заявки по клиенту» и менеджеру');
          } catch (e) { req.disabled = false; req.textContent = 'Запросить недостающие'; alertMsg('Не отправилось: ' + e.message); }
        };
        w.appendChild(req);
      }
    }

    if (it.t === 'r') {
      w.classList.add('col');
      w.appendChild(segmented(it.o, v, function (x) {
        D[it.id] = x; haptic();
        var drives = L.sections.some(function (sec) { return sec.i.some(function (q) { return q.when && q.when[it.id] !== undefined; }); });
        if (drives) { render(); changed(); } else redraw();
      }, 'wrap'));
    }

    if (it.t === 'f' || it.t === 'd') {
      w.classList.add('col');
      var inp = el('input', 'inp');
      if (it.t === 'd') inp.type = 'date';
      inp.value = v || '';
      inp.placeholder = 'Не заполнено';
      inp.oninput = function () { D[it.id] = inp.value; changed(); };
      inp.onchange = function () { summary(); };
      w.appendChild(inp);
    }

    if (it.t === 'term') {
      w.classList.add('col');
      var tv = v || {};
      var two = el('div', 'two');
      var a = el('input', 'inp'); a.type = 'date'; a.value = tv.from || '';
      var b = el('input', 'inp'); b.type = 'date'; b.value = tv.to || '';
      var info = el('div', 'meta');
      function upd() {
        D[it.id] = { from: a.value, to: b.value };
        var m = termMonths(D[it.id]);
        info.textContent = m == null ? '' : (m < 12 ? 'Срок ' + m + ' мес. — меньше года, ставка 16,5%' : 'Срок ' + Math.floor(m / 12) + ' г. ' + (m % 12) + ' мес.');
        info.className = 'meta' + (m != null && m < 12 ? ' warn' : '');
        w.classList.toggle('st-bad', m != null && m < 12);
        w.classList.toggle('st-ok', m != null && m >= 12);
      }
      a.onchange = function () { upd(); changed(); };
      b.onchange = function () { upd(); changed(); };
      two.appendChild(cap('с', a)); two.appendChild(cap('по', b));
      w.appendChild(two); w.appendChild(info);
      if (tv.from && tv.to) upd();
    }

    if (it.t === 'sig') {
      w.classList.add('col');
      if (v && v.at) {
        w.classList.add('st-ok');
        var m2 = el('div', 'meta signed', v.by + ', ' + v.at);
        var undo = el('button', 'link', 'Отменить'); undo.type = 'button';
        undo.onclick = function () { D[it.id] = undefined; haptic(); redraw(); };
        m2.appendChild(undo);
        w.appendChild(m2);
      } else {
        var btn = el('button', 'sign', 'Подтвердить'); btn.type = 'button';
        btn.onclick = function () { D[it.id] = { by: ME, at: today() }; haptic('ok'); redraw(); };
        w.appendChild(btn);
      }
    }
    return w;
  }

  function cap(t, input) { var x = el('label', 'cap'); x.appendChild(el('span', null, t)); x.appendChild(input); return x; }
  function note(it, ph) {
    var t = el('textarea', 'note');
    t.placeholder = ph; t.rows = 2;
    t.value = (D[it.id] && D[it.id].c) || '';
    t.oninput = function () { D[it.id].c = t.value; changed(); };
    return t;
  }

  // ── Итоги: капсула прогресса + список проблем ─────────
  function stats() {
    var items = allItems(), done = 0, probs = [];
    items.forEach(function (it) {
      if (resolved(it)) done++;
      var v = D[it.id];
      if (it.t === 'k' && v && v.s === 'bad') probs.push({ l: it.l, c: v.c, flag: false });
      if (it.t === 'flag' && v && v.s === 'yes') probs.push({ l: it.l, c: v.c, flag: true });
      if (it.t === 'docs' && v && isProblem(it)) {
        var ml = it.o.filter(function (x) { return v.m && v.m[x] === 'bad'; }).concat(String(v.other || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean));
        probs.push({ l: 'Не хватает документов', c: ml.join(', ') + (v.reqAt ? ' (запрошено ' + v.reqAt + ')' : ''), flag: false });
      }
      if (it.t === 'term') { var m = termMonths(v); if (m != null && m < 12) probs.push({ l: 'Срок договора меньше года', c: m + ' мес., ставка 16,5%', flag: false }); }
    });
    return { total: items.length, done: done, probs: probs };
  }

  function summary() {
    var s = stats();
    var pct = s.total ? s.done / s.total : 0;
    var ring = document.getElementById('ring');
    var C = 2 * Math.PI * 15;
    ring.style.strokeDasharray = C;
    ring.style.strokeDashoffset = C * (1 - pct);
    document.getElementById('pnum').textContent = s.done;
    document.getElementById('ptot').textContent = 'из ' + s.total;
    var pb = document.getElementById('pbad');
    pb.textContent = s.probs.length ? s.probs.length + (s.probs.length === 1 ? ' проблема' : s.probs.length < 5 ? ' проблемы' : ' проблем') : 'Без проблем';
    pb.className = 'pbad' + (s.probs.length ? ' on' : '');

    var box = document.getElementById('probs');
    box.innerHTML = '';
    if (!s.probs.length) { box.hidden = true; return; }
    box.hidden = false;
    box.appendChild(el('div', 'pt', 'Требует внимания'));
    s.probs.forEach(function (p) {
      var r = el('div', 'pr' + (p.flag ? ' fl' : ''));
      r.appendChild(el('span', 'dot'));
      var tx = el('div', 'ptx');
      tx.appendChild(el('div', 'pl', p.l));
      if (p.c) tx.appendChild(el('div', 'pc', p.c));
      r.appendChild(tx);
      box.appendChild(r);
    });
  }
  document.getElementById('capsule').onclick = function () {
    var p = document.getElementById('probs');
    if (!p.hidden) p.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // ── Сохранение ────────────────────────────────────────
  var timer = null, refresh = null;
  var LKEY = 'zamery_cl_' + CASE.id;
  var lastBackup = null, localSaved = false, connectionBlocked = false, accessDenied = false;
  function backup() {
    localSaved = false;
    try {
      // A print/connection check with no local edits must not replace a pending
      // draft written by another window for this same client.
      var current = localStorage.getItem(LKEY);
      if (JSON.stringify(D) === lastSaved && current && current !== lastBackup) return false;
      var value = JSON.stringify({ t: Date.now(), d: D, noteBase: noteBase, revision: checklistRevision });
      localStorage.setItem(LKEY, value);
      // Some webviews can silently reject a storage write. Only promise recovery
      // after reading back the exact draft, including its note/revision baseline.
      if (localStorage.getItem(LKEY) === value) { lastBackup = value; localSaved = true; }
    } catch (e) {}
    return localSaved;
  }
  function dropBackup() {
    // An ACK from this window must not delete a newer draft from another one.
    try { if (lastBackup !== null && localStorage.getItem(LKEY) === lastBackup) localStorage.removeItem(LKEY); } catch (e) {}
    lastBackup = null; localSaved = false;
  }
  function connectionStatus() {
    setSt('err', localSaved ? 'На устройстве · нужна проверка связи' : 'Не сохранено · не закрывайте окно');
  }
  function blockConnection() {
    connectionBlocked = true;
    clearTimeout(timer); clearTimeout(retryTimer); clearInterval(countdown);
    backup(); connectionStatus();
  }
  function responseResult(response, text) {
    var value = null;
    try { value = JSON.parse(text); } catch (_) {}
    var valid = value && typeof value === 'object' && !Array.isArray(value);
    var status = Number(response.status);
    return { data: valid ? value : null, ok: status >= 200 && status < 300 && valid && value.ok === true,
      // Gateway pages can use 200 as well as 403/503. They are never an API ACK.
      connection: !valid && status !== 429,
      denied: valid && (status === 401 || status === 403),
      reason: status === 401 || status === 403 ? 'нет доступа — откройте чек-лист кнопкой бота'
        : status === 429 ? 'сервер занят' : 'сервер временно недоступен' };
  }
  function sameSnapshot(left, right) {
    function ordered(key, value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      var result = {}; Object.keys(value).sort().forEach(function (name) { result[name] = value[name]; }); return result;
    }
    return JSON.stringify(left, ordered) === JSON.stringify(right, ordered);
  }
  var editGeneration = 0;
  function changed() {
    editGeneration++;
    if (inFlight) dirty = true;
    backup();
    if (connectionBlocked) connectionStatus();
    else if (accessDenied) setSt('err', 'Не сохранено · откройте чек-лист кнопкой бота');
    else setSt('saving', 'Сохраняю…');
    summary();
    clearTimeout(refresh); refresh = setTimeout(refreshCounters, 250);
    clearTimeout(timer); if (!connectionBlocked && !accessDenied) timer = setTimeout(flush, 2500);
  }
  function refreshCounters() {
    // Обновляем счётчики в заголовках разделов без полной перерисовки
    L.sections.forEach(function (s, si) {
      var box = document.getElementById('g-s' + si); if (!box) return;
      var items = s.i.filter(visible);
      var done = items.filter(resolved).length, probs = items.filter(isProblem).length;
      var gc = box.querySelector('.gc'); if (gc) { gc.textContent = done + '/' + items.length; gc.classList.toggle('full', done === items.length); }
      var gp = box.querySelector('.gp');
      if (probs && !gp) { gp = el('span', 'gp'); box.querySelector('.gh').insertBefore(gp, gc); }
      if (gp) { if (probs) gp.textContent = probs; else gp.remove(); }
    });
  }
  function setSt(cls, t) {
    var s = document.getElementById('st'); s.className = 'st ' + cls; s.textContent = t;
    document.getElementById('connectionBtn').hidden = !connectionBlocked || checklistConflict || noteConflict !== null;
    // Пока есть несохранённое — Telegram переспросит перед закрытием
    try { if (cls === 'ok') tg.disableClosingConfirmation(); else tg.enableClosingConfirmation(); } catch (e) {}
  }

  // Один запрос за раз; всё, что изменилось во время отправки, уйдёт следующим запросом.
  // Краткие обрывы повторяем автоматически; страницу проверки соединения
  // можно открыть только явным действием после подтверждённой локальной записи.
  var inFlight = false, dirty = false, failCount = 0, retryTimer = null, countdown = null, pendingSave = null;
  var lastSaved = JSON.stringify(D), retryAfter = 0;
  async function checklistRequest(url, options, consume) {
    var controller = typeof AbortController === 'function' ? new AbortController() : null, deadlineTimer;
    var requestOptions = Object.assign({}, options);
    if (controller) requestOptions.signal = controller.signal;
    var deadline = new Promise(function (_, reject) {
      deadlineTimer = setTimeout(function () {
        var error = new Error('Сервер не ответил вовремя. Повторите попытку.'); error.code = 'CHECKLIST_TIMEOUT';
        reject(error);
        if (controller) try { controller.abort(); } catch (_) {}
      }, 30000);
    });
    try { return await Promise.race([Promise.resolve(fetch(url, requestOptions)).then(consume), deadline]); }
    finally { clearTimeout(deadlineTimer); }
  }
  function appendStage(event) {
    if (event) {
      var history = document.getElementById('case-history');
      var list = history && history.querySelector('ol');
      if (list && list.firstElementChild?.dataset.revision !== String(event.revision)) {
        var row = el('li'); row.dataset.revision = String(event.revision);
        row.appendChild(el('strong', '', event.from_stage + ' → ' + event.to_stage));
        row.appendChild(el('br'));
        row.appendChild(el('small', '', new Date(event.at).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) +
          ' мск · ' + (event.name || 'Сотрудник') + ' · ' + (event.source === 'checklist' ? 'чек-лист' : 'карточка')));
        list.prepend(row); history.hidden = false;
      }
    }
  }
  function flush() {
    clearTimeout(timer);
    if (pendingSave) { dirty = true; return pendingSave; }
    var operation = saveChanges();
    pendingSave = operation;
    var finished = function () { if (pendingSave === operation) pendingSave = null; };
    operation.then(finished, finished);
    return operation;
  }
  async function saveChanges() {
    if (CASE.archived) return true;
    clearTimeout(retryTimer); clearInterval(countdown);
    if (checklistConflict) {
      setSt('err', 'Чек-лист изменился в другом окне. Нажмите, чтобы сохранить копию и открыть актуальные ответы.');
      return false;
    }
    if (noteConflict !== null) {
      setSt('err', 'Заметка изменилась в другом окне. Нажмите здесь, чтобы сохранить свой черновик.');
      return false;
    }
    if (connectionBlocked) { backup(); connectionStatus(); return false; }
    if (accessDenied) { backup(); setSt('err', 'Не сохранено · откройте чек-лист кнопкой бота'); return false; }
    var s = stats();
    var sentNote = D._comment || '';
    var body = JSON.stringify({ case_id: CASE.id, data: D, done: s.done, total: s.total, expectedNote: noteBase, expectedRevision: checklistRevision });
    var snapshot = JSON.stringify(D);
    if (snapshot === lastSaved) { noteBase = sentNote; dropBackup(); setSt('ok', 'Сохранено'); return true; } // ничего не изменилось — не нагружаем сервер
    inFlight = true; dirty = false;
    var ok = false, why = '', savedNote = sentNote;
    try {
      var received = await checklistRequest('/api/checklist/save', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: body
      }, async function (response) {
        return { response: response, text: await response.text() };
      });
      var r = received.response;
      retryAfter = parseInt(r.headers.get('Retry-After')) || 0;
      var result = responseResult(r, received.text), j = result.data;
      ok = result.ok && typeof j.note === 'string' && Number.isSafeInteger(j.revision) && j.revision >= 0;
      if (ok && typeof j.note === 'string') savedNote = j.note;
      if (ok && Number.isSafeInteger(j.revision)) checklistRevision = j.revision;
      if (r.status === 409 && j && ['checklist_conflict', 'checklist_version_required'].indexOf(j.code) !== -1) checklistConflict = true;
      if (r.status === 409 && j && j.code === 'note_conflict' && typeof j.note === 'string') {
        noteConflict = j.note;
      }
      if (!ok) {
        why = result.reason;
        connectionBlocked = result.connection;
        accessDenied = result.denied;
        console.log('save failed', r.status, j && j.code || '');
      }
    } catch (e) { why = e.code === 'CHECKLIST_TIMEOUT' ? 'сервер не ответил вовремя' : 'нет связи'; }
    inFlight = false;
    if (checklistConflict) { backup(); setSt('err', 'Чек-лист изменился в другом окне. Нажмите, чтобы сохранить копию и открыть актуальные ответы.'); return false; }
    if (noteConflict !== null) {
      backup();
      setSt('err', 'Заметка изменилась в другом окне. Нажмите здесь, чтобы сохранить свой черновик.');
      return false;
    }
    if (ok) {
      appendStage(j.stageEvent);
      var draftNote = D._comment || '';
      if (savedNote !== sentNote && draftNote !== sentNote && draftNote !== savedNote) {
        noteConflict = savedNote;
        backup();
        setSt('err', 'Заметка изменилась в другом окне. Нажмите здесь, чтобы сохранить свой черновик.');
        return false;
      }
      noteBase = savedNote;
      if (sentNote !== savedNote) {
        if (draftNote === sentNote) {
          D._comment = savedNote;
          var editor = document.getElementById('lawyer-note');
          if (editor) editor.value = savedNote;
        }
        var savedData = JSON.parse(snapshot);
        savedData._comment = savedNote;
        snapshot = JSON.stringify(savedData);
      }
      failCount = 0; lastSaved = snapshot;
      if (dirty || JSON.stringify(D) !== snapshot) { backup(); setSt('saving', 'Сохраняю…'); timer = setTimeout(flush, 400); }
      else {
        dropBackup(); setSt('ok', 'Сохранено');
        if (D._stage === 'Архив') { if (CFG.desktop && window.lrsReload) window.lrsReload(true); else window.location.reload(); }
      }
      return true;
    }
    // Recopy the latest edit after a failed request: another window may have
    // acknowledged its own snapshot while this request was still pending.
    backup();
    if (connectionBlocked) { blockConnection(); return false; }
    if (accessDenied) { setSt('err', 'Не сохранено · откройте чек-лист кнопкой бота'); return false; }
    failCount++;
    if (failCount >= 3) { setSt('err', 'Не сохранено (' + why + '). Нажмите для повтора.'); return false; }
    var wait = Math.max(Math.min(retryAfter, 120), Math.min(40, 5 * Math.pow(2, failCount - 1)));
    var left = wait;
    setSt('err', 'Не сохранено (' + why + '), повтор через ' + left + ' с');
    countdown = setInterval(function () {
      left--;
      if (left > 0) setSt('err', 'Не сохранено (' + why + '), повтор через ' + left + ' с');
    }, 1000);
    retryTimer = setTimeout(function () { clearInterval(countdown); setSt('saving', 'Сохраняю…'); flush(); }, wait * 1000);
    return false;
  }
  // A Mac window may close before the debounce timer, or during an earlier write.
  // Never dismiss on the acknowledgement of an older version of the form.
  if (CFG.desktop) {
    window.lrsFlush = async function () {
      do {
        if (!await flush()) return false;
      } while (inFlight || JSON.stringify(D) !== lastSaved);
      return true;
    };
  }
  // Свернули Telegram или закрыли чек-лист — сохраняем сразу
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') flush(); });
  window.addEventListener('pagehide', function () { flush(); });
  window.addEventListener('online', function () { failCount = 0; flush(); });
  document.getElementById('connectionBtn').onclick = function () {
    if (!connectionBlocked || checklistConflict || noteConflict !== null) return;
    clearTimeout(timer); clearTimeout(retryTimer); clearInterval(countdown);
    if (!backup()) { connectionStatus(); return; }
    // Reload this same webview, retaining Telegram auth/session and cookies.
    // Opening an external browser would not repair the mini-app's connection.
    if (CFG.desktop && window.lrsReload) window.lrsReload(false); else window.location.reload();
  };
  // Тап по статусу — сохранить прямо сейчас
  document.getElementById('st').onclick = function () {
    if (checklistConflict) {
      var recovery = JSON.stringify({ case_id: CASE.id, data: D, revision: checklistRevision }, null, 2);
      try { localStorage.setItem(LKEY + ':recovery', recovery); }
      catch (error) { alertMsg('Не удалось сохранить копию на устройстве. Не закрывайте чек-лист и повторите попытку.'); return; }
      if (CFG.desktop && window.lrsRecovery) {
        window.lrsRecovery(recovery).then(function (saved) {
          if (saved) { dropBackup(); window.lrsReload(false); }
        }).catch(function () { alertMsg('Не удалось сохранить копию. Сохраните изменения перед закрытием.'); });
        return;
      }
      var copy = document.createElement('a'), copyUrl = URL.createObjectURL(new Blob([recovery], { type: 'application/json' }));
      copy.href = copyUrl; copy.download = 'checklist-draft-' + CASE.id + '.json'; copy.click();
      setTimeout(function () { URL.revokeObjectURL(copyUrl); }, 1000);
      dropBackup();
      if (CFG.desktop && window.lrsReload) window.lrsReload(false); else window.location.reload();
      return;
    }
    if (noteConflict !== null) {
      var message = 'Заметка изменилась в другом окне. Заменить её вашим черновиком?';
      var resolve = function (confirmed) {
        if (!confirmed) return;
        noteBase = noteConflict; noteConflict = null; backup(); flush();
      };
      if (tg && tg.showConfirm) tg.showConfirm(message, resolve); else resolve(window.confirm(message));
      return;
    }
    if (connectionBlocked) { document.getElementById('connectionBtn').onclick(); return; }
    accessDenied = false; failCount = 0; flush();
  };
  document.getElementById('st').onkeydown = function (event) {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); this.onclick(); }
  };
  async function saveLatest() {
    do {
      if (!await flush()) throw new Error('Сначала сохраните актуальные ответы. Проверьте сообщение внизу чек-листа.');
    } while (inFlight || JSON.stringify(D) !== lastSaved);
  }
  if (typeof initChecklistShare === 'function') initChecklistShare(CASE.id, saveLatest, checklistRequest);
  if (typeof initCaseFolder === 'function') initCaseFolder(CASE.id, null, saveLatest);
  document.getElementById('printBtn').onclick = async function () {
    // Внутри Telegram печать не работает — открываем версию для печати в браузере (там «Сохранить как PDF»)
    var button = document.getElementById('printBtn');
    if (button.disabled) return;
    button.disabled = true;
    try {
      failCount = 0;
      await saveLatest();
      var printed = await checklistRequest('/api/checklist/printlink', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ case_id: CASE.id }) }, async function (response) { return responseResult(response, await response.text()); });
      if (!printed.ok) {
        if (printed.connection) blockConnection();
        throw new Error(printed.connection ? 'Проверьте соединение кнопкой внизу чек-листа. Ответы остаются в форме.' : printed.reason);
      }
      var j = printed.data;
      if (typeof j.url !== 'string' || !j.url) throw new Error('Сервер не вернул ссылку для печати. Повторите попытку.');
      // The lawyer can keep typing while the navigation link is loading.
      await saveLatest();
      if (tg && tg.openLink && tg.initData) tg.openLink(j.url); else location.href = j.url;
    } catch (e) { alertMsg('Не удалось открыть печать: ' + e.message); }
    finally { button.disabled = false; }
  };
  if (/[?&]print=1/.test(location.search)) {
    Object.keys(OPEN).forEach(function (k) { OPEN[k] = true; });
    setTimeout(function () { window.print(); }, 700);
  }

  // Если в прошлый раз закрыли до сохранения — восстанавливаем отметки с телефона и досохраняем
  var restored = false;
  try {
    var storedBackup = localStorage.getItem(LKEY), bk = JSON.parse(storedBackup || 'null');
    if (!CASE.archived && bk && bk.d && Date.now() - bk.t < 7 * 24 * 3600 * 1000) {
      lastBackup = storedBackup; localSaved = true;
      if (sameSnapshot(bk.d, D)) {
        // The previous request committed before its ACK was lost. Keep the
        // complete current server snapshot and its revision/note baseline.
        dropBackup();
      } else {
        var noteProtected = D._workspaceNote === true;
        D = bk.d; restored = true;
        if (Number.isSafeInteger(bk.revision)) { checklistConflict = bk.revision !== checklistRevision; checklistRevision = bk.revision; }
        else checklistConflict = true;
        if (typeof bk.noteBase === 'string') noteBase = bk.noteBase;
        else if (noteProtected && (D._comment || '') !== noteBase) noteConflict = noteBase;
      }
    }
  } catch (e) {}
  render();
  loadReminders();
  if (restored) { setSt('saving', 'Восстановлены несохранённые отметки, сохраняю…'); setTimeout(flush, 300); }
  else setSt('ok', CASE.archived ? 'Архив · только чтение' : 'Сохранено');

  // Only a clean, idle editor may adopt another device's answers. Recheck
  // after the response, even if a local write completed during the request.
  var polling = false;
  function canRefresh() {
    return document.visibilityState === 'visible' && !CASE.archived && D._stage !== 'Архив' &&
      !pendingSave && !inFlight && !checklistConflict && noteConflict === null && !accessDenied &&
      !connectionBlocked && !REM_PENDING && !REM_ATTEMPT && !REM?.some(r => r.savingDeadline) &&
      !document.activeElement?.matches('input,textarea,select,[contenteditable]') &&
      !document.querySelector('#archive-prompt,.remedit[open],.remx:disabled,.reqbtn:disabled,#rework-message,#printBtn:disabled,#sharePanel[open],#folderPanel[open]') &&
      JSON.stringify(D) === lastSaved;
  }
  async function syncVisible() {
    if (polling || !canRefresh()) return;
    polling = true;
    var generation = editGeneration, revision = checklistRevision, note = noteBase;
    try {
      var update = await checklistRequest('/checklist/view?case_id=' + CASE.id + '&sync=1', {
        method:'POST', headers:{ 'Content-Type':'application/json' },
        body:JSON.stringify({ case_id:CASE.id, revision:revision, note:note,
          reminders:REM?.map(r => [r.id, r.deadline || null]) })
      }, function (response) { return response.ok ? response.json() : null; });
      if (!update?.ok || generation !== editGeneration || revision !== checklistRevision || note !== noteBase || !canRefresh()) return;
      if (update.changed === false) {
        if (update.remindersChanged === true) await loadReminders(true);
        return;
      }
      if (update.changed !== true || update.case_id !== CASE.id ||
          !Number.isSafeInteger(update.revision) || update.revision < revision ||
          !update.data || typeof update.data !== 'object' || Array.isArray(update.data)) return;
      if (update.data._stage === 'Архив' && !CFG.desktop) {
        // The server renders restore controls and the current decision deadline
        // only for archived cases. Do not reload over an unbacked reminder.
        if ((REM_DRAFT.text || REM_DRAFT.deadline) &&
            !sameSnapshot(JSON.parse(localStorage.getItem(reminderDraftKey) || 'null')?.draft, REM_DRAFT)) return;
        CASE.archived = true;
        root.inert = true;
        window.location.reload();
        return;
      }
      var y = window.scrollY;
      root.querySelectorAll('.grp[id^="g-"]').forEach(function (section) {
        OPEN[section.id.slice(2)] = !section.classList.contains('closed');
      });
      D = CFG.data = update.data;
      // Match the protected draft baseline from a fresh page without weakening
      // the exact comparison used to recover a lost save acknowledgement.
      if (update.noteProtected === true) D._workspaceNote = true;
      noteBase = D._comment || '';
      checklistRevision = CASE.revision = update.revision;
      CASE.archived = D._stage === 'Архив';
      lastSaved = JSON.stringify(D);
      if (Array.isArray(update.events)) update.events.forEach(appendStage);
      // Showing the history above the list can already shift the browser's
      // scroll anchor. Restore the pre-update position in this same render.
      render(y);
      if (CASE.archived) setSt('ok', 'Архив · только чтение');
      // Mac navigation reapplies the active section in a MutationObserver.
      if (CFG.desktop) requestAnimationFrame(function () { if (generation === editGeneration) window.scrollTo(0, y); });
      if (update.remindersChanged === true && !CASE.archived) await loadReminders(true);
    } catch (_) {
      // A missed read must never trigger the save retry or overwrite a draft.
    } finally { polling = false; }
  }
  if (!CASE.archived && !new URLSearchParams(location.search).has('print')) {
    document.addEventListener('visibilitychange', syncVisible);
    window.addEventListener('focus', syncVisible);
    window.addEventListener('online', syncVisible);
    setInterval(syncVisible, 25000);
  }
}

function checklistPage(c, L, actorId, desktop = false, staff) {
  const archived = c.data?._stage === 'Архив';
  const archiveUI = require('./checklist-setup');
  const share = archived ? null : require('./checklist-share-ui');
  const folder = !archived && require('./case-folder').isOwner(c,staff,actorId) ? require('./case-folder-ui') : null;
  var css = [
    ':root{--bg:#E8EEF6;--ink:#0E1A2B;--ink2:#5B6B82;--glass:rgba(255,255,255,.56);--glass2:rgba(255,255,255,.72);--edge:rgba(255,255,255,.85);--hair:rgba(14,26,43,.08);--well:rgba(14,26,43,.06);',
    ' --ok:#1FA971;--bad:#E5484D;--na:#8A94A6;--warn:#C27C0E;--accent:#2F6BFF;--o1:#8EC5FF;--o2:#C3B2FF;--o3:#9CEBD3;--shadow:0 10px 30px rgba(30,52,90,.12),0 1px 2px rgba(30,52,90,.06)}',
    '[data-theme=dark]{--bg:#070B16;--ink:#EEF2F8;--ink2:#93A0B5;--glass:rgba(28,36,56,.48);--glass2:rgba(36,46,70,.62);--edge:rgba(255,255,255,.14);--hair:rgba(255,255,255,.08);--well:rgba(255,255,255,.07);',
    ' --ok:#34C98A;--bad:#FF6369;--na:#7C879A;--warn:#F2B243;--accent:#6E9BFF;--o1:#1D4ED8;--o2:#6D28D9;--o3:#0F766E;--shadow:0 12px 34px rgba(0,0,0,.45),0 1px 0 rgba(255,255,255,.04) inset}',
    '*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}',
    'html{background:var(--bg)}',
    'body{font:15px/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Segoe UI",Roboto,sans-serif;color:var(--ink);min-height:100vh;padding:0 14px 120px;letter-spacing:-.01em}',
    '.field{position:fixed;inset:-20%;z-index:-1;pointer-events:none;filter:blur(60px);opacity:.75}',
    '[data-theme=dark] .field{opacity:.42}',
    '.field i{position:absolute;border-radius:50%}',
    '.field i:nth-child(1){width:55%;height:45%;left:-5%;top:5%;background:var(--o1)}',
    '.field i:nth-child(2){width:50%;height:45%;right:-5%;top:30%;background:var(--o2)}',
    '.field i:nth-child(3){width:55%;height:40%;left:15%;bottom:0;background:var(--o3)}',
    '.glass{background:var(--glass);-webkit-backdrop-filter:blur(24px) saturate(180%);backdrop-filter:blur(24px) saturate(180%);border:1px solid var(--edge);box-shadow:var(--shadow);position:relative}',
    '.glass:before{content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;background:linear-gradient(180deg,rgba(255,255,255,.35),rgba(255,255,255,0) 38%)}',
    '[data-theme=dark] .glass:before{background:linear-gradient(180deg,rgba(255,255,255,.08),rgba(255,255,255,0) 40%)}',
    // шапка
    '.top{padding:18px 4px 10px}',
    '.kicker{font-size:13px;color:var(--ink2);font-weight:500}',
    'h1{font-size:28px;line-height:1.1;font-weight:700;letter-spacing:-.025em;margin:4px 0 6px}',
    '.facts{font-size:14px;color:var(--ink2);line-height:1.5}',
    '.facts b{color:var(--ink);font-weight:600}',
    // капсула прогресса
    '#capsule{position:sticky;top:10px;z-index:5;display:flex;align-items:center;gap:12px;padding:10px 16px 10px 10px;border-radius:999px;margin:12px 0 14px;cursor:pointer;width:100%;color:var(--ink);font:inherit;text-align:left;background:var(--glass2)}',
    '#capsule svg{width:40px;height:40px;flex-shrink:0;transform:rotate(-90deg)}',
    '#capsule .trk{fill:none;stroke:var(--well);stroke-width:4}',
    '#ring{fill:none;stroke:var(--ok);stroke-width:4;stroke-linecap:round;transition:stroke-dashoffset .45s cubic-bezier(.2,.8,.2,1)}',
    '.pnums{display:flex;align-items:baseline;gap:5px}',
    '#pnum{font-size:22px;font-weight:700;letter-spacing:-.03em;font-variant-numeric:tabular-nums}',
    '#ptot{font-size:14px;color:var(--ink2)}',
    '.pbad{margin-left:auto;font-size:13px;font-weight:600;color:var(--ok);padding:6px 11px;border-radius:999px;background:var(--well)}',
    '.pbad.on{color:#fff;background:var(--bad)}',
    // проблемы
    '#probs{border-radius:22px;padding:14px 16px;margin-bottom:14px;border-color:color-mix(in srgb,var(--bad) 45%,var(--edge))}',
    '#probs .pt{font-size:15px;font-weight:700;color:var(--bad);margin-bottom:8px}',
    '.pr{display:flex;gap:10px;padding:7px 0;border-top:1px solid var(--hair)}',
    '.pr:first-of-type{border-top:0}',
    '.dot{width:8px;height:8px;border-radius:50%;background:var(--warn);margin-top:6px;flex-shrink:0}',
    '.pr.fl .dot{background:var(--bad);box-shadow:0 0 0 4px color-mix(in srgb,var(--bad) 20%,transparent)}',
    '.pl{font-size:14px;font-weight:600}.pc{font-size:13px;color:var(--ink2);margin-top:1px}',
    // группы
    '.grp{border-radius:22px;margin-bottom:12px;overflow:hidden}',
    '.grp.red{border-color:color-mix(in srgb,var(--bad) 40%,var(--edge))}',
    '.gh{display:flex;align-items:center;gap:8px;width:100%;padding:14px 16px;background:none;border:0;color:var(--ink);font:inherit;text-align:left;cursor:pointer;position:relative}',
    '.gt{flex:1;font-size:16px;font-weight:650;letter-spacing:-.015em}',
    '.grp.red .gt{color:var(--bad)}',
    '.gc{font-size:13px;color:var(--ink2);font-variant-numeric:tabular-nums}',
    '.gc.full{color:var(--ok);font-weight:600}',
    '.gp{min-width:20px;height:20px;padding:0 6px;border-radius:10px;background:var(--bad);color:#fff;font-size:12px;font-weight:700;display:inline-flex;align-items:center;justify-content:center}',
    '.chev{width:9px;height:9px;border-right:2px solid var(--ink2);border-bottom:2px solid var(--ink2);transform:rotate(45deg);margin:-4px 2px 0 4px;transition:transform .25s}',
    '.grp.closed .chev{transform:rotate(-45deg);margin-top:0}',
    '.grp.closed .gb{display:none}',
    '.gb{padding:0 0 6px}',
    // строки
    '.row{position:relative;padding:12px 16px 12px 20px;border-top:1px solid var(--hair);display:flex;align-items:center;gap:12px;flex-wrap:wrap}',
    '.row.col{display:block}',
    '.row:before{content:"";position:absolute;left:8px;top:14px;bottom:14px;width:3px;border-radius:2px;background:transparent;transition:background .2s}',
    '.row.st-ok:before{background:var(--ok)}.row.st-bad:before{background:var(--bad)}.row.st-na:before{background:var(--na)}',
    '.row.st-na .lbl{color:var(--ink2)}',
    '.line{flex:1 1 180px;min-width:0}',
    '.lbl{font-size:15px;line-height:1.35}',
    '.row.col .lbl{margin-bottom:8px;font-size:14px;color:var(--ink2)}',
    // сегменты
    '.seg{display:inline-flex;padding:3px;border-radius:12px;background:var(--well);gap:2px;flex-shrink:0}',
    '.seg.wrap{display:flex;flex-wrap:wrap;gap:4px;background:none;padding:0}',
    '.sg{border:0;background:none;color:var(--ink);font:inherit;font-size:13px;font-weight:550;padding:7px 11px;border-radius:9px;cursor:pointer;white-space:nowrap;transition:background .18s,color .18s,transform .12s}',
    '.sg:active{transform:scale(.96)}',
    '.seg.wrap .sg{background:var(--well);padding:8px 13px;border-radius:11px}',
    '.sg.on{background:var(--glass2);box-shadow:0 1px 3px rgba(0,0,0,.12),0 0 0 .5px var(--edge) inset;color:var(--ink)}',
    '.seg.wrap .sg.on{background:var(--accent);color:#fff;box-shadow:none}',
    '.sg.on.v-ok{background:var(--ok);color:#fff}',
    '.sg.on.v-bad,.sg.on.v-yes{background:var(--bad);color:#fff}',
    '.sg.on.v-na{background:var(--na);color:#fff}',
    // поля
    '.inp,.note{width:100%;font:inherit;font-size:15px;color:var(--ink);background:var(--well);border:1px solid transparent;border-radius:12px;padding:10px 12px;outline:none;-webkit-appearance:none}',
    '.inp:focus,.note:focus{border-color:var(--accent);background:var(--glass2)}',
    '.note{margin-top:10px;resize:vertical;border-color:color-mix(in srgb,var(--bad) 35%,transparent)}',
    '.two{display:flex;gap:8px}.cap{flex:1}.cap span{display:block;font-size:12px;color:var(--ink2);margin-bottom:4px}',
    '.meta{font-size:12.5px;color:var(--ink2);margin-top:6px;width:100%}',
    '.meta.warn{color:var(--warn);font-weight:600}',
    '.meta.signed{font-size:14px;color:var(--ok);font-weight:600}',
    '.link{background:none;border:0;color:var(--ink2);font:inherit;font-size:13px;text-decoration:underline;margin-left:10px;cursor:pointer}',
    '.sign{border:0;border-radius:12px;padding:10px 16px;font:inherit;font-weight:600;color:#fff;background:var(--accent);cursor:pointer}',
    '.reqbtn{margin-top:10px;width:100%}.reqbtn:disabled{opacity:.6}',
    '.remrow{flex-wrap:nowrap}.remrow.due:before{background:var(--warn)}',
    '.remx{flex-shrink:0;width:34px;height:34px;border-radius:17px;border:0;background:var(--well);color:var(--ok);font-size:16px;font-weight:700;cursor:pointer}',
    '.remdates{width:100%;margin-top:8px;flex-wrap:wrap}.remdates .cap{min-width:124px}.remdates .inp{min-width:0;min-height:40px;padding:8px}',
    '.remedit summary,.remclear{color:var(--accent);font:inherit;font-size:14px;font-weight:600;cursor:pointer;padding:9px 0;border:none;background:none}',
    '.remedit .sign{margin:8px 10px 0 0}.remedit .inp{min-width:0}.remclear{color:var(--bad)}',
    '.sign:disabled{opacity:.6}',
    '.skip{font-size:12.5px;font-weight:650;color:var(--accent);background:color-mix(in srgb,var(--accent) 14%,transparent);padding:5px 10px;border-radius:999px;cursor:pointer;white-space:nowrap}',
    '.doclist{margin:-2px 0 10px}',
    '.docrow{display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--hair)}',
    '.docrow:last-child{border-bottom:0}',
    '.docname{flex:1;font-size:14.5px;line-height:1.3}',
    '.docrow.lack .docname{color:var(--bad);font-weight:600}',
    '.misslist{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}',
    '.miss{border:1px solid var(--hair);background:var(--well);color:var(--ink);font:inherit;font-size:13px;padding:7px 11px;border-radius:10px;cursor:pointer;text-align:left}',
    '.miss.on{background:color-mix(in srgb,var(--bad) 16%,transparent);border-color:color-mix(in srgb,var(--bad) 50%,transparent);color:var(--bad);font-weight:600}',
    '.note.plain{border-color:transparent;margin-top:0}',
    // нижняя панель
    '.dock{position:fixed;left:12px;right:12px;bottom:max(12px,env(safe-area-inset-bottom));z-index:6;border-radius:30px;display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;padding:8px 8px 8px 18px;background:var(--glass2)}',
    '.st{flex:1;min-width:0;min-height:44px;font-size:13px;color:var(--ink2);display:flex;align-items:center;gap:7px;overflow-wrap:anywhere}',
    '.st:before{content:"";flex:none;width:7px;height:7px;border-radius:50%;background:var(--ok)}',
    '.st.saving:before{background:var(--warn)}.st.err{color:var(--bad);cursor:pointer}.st.err:before{background:var(--bad)}',
    '.pbtn{flex:none;min-height:44px;border:0;border-radius:999px;padding:11px 18px;font:inherit;font-weight:600;font-size:14px;color:var(--ink);background:var(--well);cursor:pointer}',
    '#rework-panel{border-radius:22px;padding:15px;margin:10px 0 16px}#rework-panel h2{font-size:17px}#rework-panel p{margin:8px 0;white-space:pre-wrap;overflow-wrap:anywhere}#rework-panel label{display:block;margin:10px 0 5px;font-weight:600}#rework-panel textarea{width:100%;min-height:100px;padding:10px;border:1px solid var(--hair);border-radius:12px;background:var(--well);color:var(--ink);font:inherit;resize:vertical}#rework-panel details{margin-top:12px}#rework-panel summary{cursor:pointer;padding:8px 0}#rework-panel .rework-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}#rework-panel .pbtn{display:inline-flex;align-items:center;text-decoration:none}#rework-panel [role=alert]{color:var(--bad)}#rework-panel .rework-history{border-top:1px solid var(--hair);padding:10px 0}#rework-panel [hidden]{display:none!important}',
    '#rework-panel .rework-primary{background:var(--accent);color:#fff}#rework-panel .pbtn:disabled{opacity:.65;cursor:wait}',
    '.case-section{padding:14px 16px;margin:12px 0;border-radius:20px;background:var(--glass);border:1px solid var(--edge)}.case-section h2{font-size:17px}.case-section p,.archive-prompt p{margin:8px 0}.case-section small{color:var(--ink2)}',
    '.case-controls{display:flex;flex-wrap:wrap;gap:8px}.case-controls button{border:0;border-radius:14px;padding:12px 14px;min-height:44px;background:var(--well);color:var(--ink);font:inherit;font-weight:600;cursor:pointer}.case-controls .primary{background:var(--accent);color:#fff}.case-controls button:disabled{opacity:.6}',
    '.archive-prompt .sign{background:var(--bad);margin-right:8px}#case-action-status:not(:empty){margin:10px 0}#list .sg:disabled{opacity:1;cursor:default}',
    '#connectionBtn{flex:1 0 100%;background:var(--accent);color:#fff}#connectionBtn[hidden]{display:none}.pbtn:focus-visible,.st:focus-visible{outline:2px solid var(--accent);outline-offset:2px}',
    'button:focus-visible,.inp:focus-visible{outline:2px solid var(--accent);outline-offset:2px}',
    '@media (prefers-reduced-motion:reduce){*{transition:none!important}}',
    // печать
    '@media print{',
    ' html,body{background:#fff!important;color:#000;padding:0;font-size:11px}',
    ' .field,.dock,#capsule .pbad,.chev,.link,.sign,.skip,#rework-panel,.case-section{display:none!important}',
    ' .docrow{padding:2px 0}.docname{font-size:11px}.docrow.lack .docname{color:#000;text-decoration:underline}',
    ' .glass{background:#fff!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important;box-shadow:none!important;border:1px solid #bbb}',
    ' .glass:before{display:none}',
    ' #capsule{position:static;border-radius:6px;padding:4px 8px;margin:6px 0}',
    ' .grp{border-radius:6px;margin-bottom:6px;break-inside:avoid}.grp.closed .gb{display:block}',
    ' .gh{padding:5px 8px}.gt{font-size:12px}.row{padding:3px 8px 3px 14px}.lbl{font-size:11px}',
    ' .seg{background:none;padding:0}.sg{padding:1px 6px;font-size:10px;border:1px solid #bbb}.sg:not(.on){display:none}',
    ' .sg.on{background:#fff!important;color:#000!important;border:1.5px solid #000;box-shadow:none}',
    ' .inp,.note{background:#fff;border:0;border-bottom:1px solid #999;border-radius:0;padding:1px;font-size:11px}',
    ' .row:before{left:4px;top:4px;bottom:4px}.row.st-ok:before,.row.st-bad:before{background:#000}',
    ' #probs{border:2px solid #000}#probs .pt{color:#000}h1{font-size:18px}',
    '}'
  ].join('\n');

  var cfg = {
    list: L, viewer: actorId, desktop, data: Object.fromEntries(Object.entries(c.data || {}).filter(function (entry) { return entry[0] !== '_handoff' && entry[0] !== '_lastClientAction'; })), stages: STAGES,
    caseInfo: { id: c.id, service: c.service, lawyer: c.lawyer_name, region: c.region, revision: Number(c.checklist_revision) || 0, archived }
  };

  var facts = [
    c.inn ? 'ИНН ' + esc(c.inn) : '',
    c.address ? esc(c.address) : '',
    'Клиент: <b>' + esc(c.client) + '</b>' + (c.phone ? ', ' + esc(c.phone) : '') + '. Юрист: <b>' + esc(c.lawyer_name) + '</b>'
  ].filter(Boolean).join('<br>');

  return '<!DOCTYPE html><html lang="ru"' + (desktop ? ' data-workspace="mac"' : '') + '><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">' +
    '<title>Чек-лист — ' + esc(c.org) + '</title>' + (desktop ? '' : '<script async src="https://telegram.org/js/telegram-web-app.js"></script><script>' + require('./auth').clientScript() + '</script>') +
    '<style>' + css + (share?.css || '') + (folder?.css || '') + '</style></head><body>' +
    '<div class="field" aria-hidden="true"><i></i><i></i><i></i></div>' +
    '<header class="top"><div class="kicker">' + esc(L.title) + '</div><h1>' + esc(c.org) + '</h1><div class="facts">' + facts + '</div></header>' +
    (folder?.button || '') +
    (archived ? archiveUI.actionPanel(c, false) : '') + archiveUI.historyPanel(c) +
    '<section id="rework-panel" class="glass" aria-labelledby="rework-title" hidden><h2 id="rework-title">Доработка заявки</h2><div id="rework-state" role="status" aria-live="polite"></div><div id="rework-content"></div></section>' +
    '<button id="capsule" class="glass" type="button" aria-label="Прогресс чек-листа">' +
    '<svg viewBox="0 0 40 40"><circle class="trk" cx="20" cy="20" r="15"/><circle id="ring" cx="20" cy="20" r="15"/></svg>' +
    '<span class="pnums"><span id="pnum">0</span><span id="ptot"></span></span><span id="pbad" class="pbad"></span></button>' +
    '<div id="probs" class="glass" hidden></div>' +
    '<main id="list"></main>' + (share?.panel || '') + (folder?.panel || '') +
    '<div class="dock glass"><span id="st" class="st" role="status" aria-live="polite" tabindex="0"></span>' + (share?.button || '') + '<button id="printBtn" class="pbtn" type="button">Печать</button><button id="connectionBtn" class="pbtn" type="button" hidden>Проверить соединение</button></div>' +
    '<script>var HOLIDAYS=' + json(HOLIDAYS) + ';var WORKING_DAYS=' + json(WORKING_DAYS) + ';var DEFAULT_HOLIDAYS=' + json(DEFAULT_HOLIDAYS) + ';' +
    [isWorkday, addWorkdays, workdaysBetween, decisionDays, mskToday, ruDate].map(function (f) { return f.toString(); }).join('\n') +
    (folder ? '\nconst initCaseFolder=' + folder.client.toString() + ';' : '') +
    (share ? '\nconst initChecklistShare=' + share.client.toString() + ';' : '') +
    '\nwindow.__CFG=' + json(cfg) + ';(' + checklistClient.toString() + ')();' +
    (archived ? '(' + archiveUI.clientActions.toString() + ')(' + JSON.stringify(String(actorId)) + ');' : '') +
    '(' + require('./case-rework-ui').toString() + ')(' + JSON.stringify(Number(c.id)) + ',' + JSON.stringify(String(actorId)) + ');</script>' +
    '</body></html>';
}

module.exports = { setupHandoff: setupHandoff, saveAudit: saveAudit, setupReportsBot: setupReportsBot, setupReportsWeb: setupReportsWeb, setupRequestsWeb: setupRequestsWeb, checklistCounts, isWorkday };
