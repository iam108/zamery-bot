'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const yauzl = require('yauzl');
const { ddl, upload, review, send } = require('../src/web/case-folder-files');

let db;
before(async () => {
  db = new PGlite();
  await db.exec(`CREATE TABLE cases(id INT PRIMARY KEY);
    INSERT INTO cases SELECT generate_series(1,10);
    ${ddl}
    ${ddl}`);
});
after(async () => { await db?.close(); });

const file = (text, changes) => ({ name:'Справка.pdf', path:'Аренда/Первичные', mime:'application/pdf',
  base64:Buffer.from('%PDF-1.6\n' + text).toString('base64'), ...changes });
const put = (caseId, text, taskId = null, changes) =>
  upload(db,{ caseId, actor:taskId ? 201 : 101, taskId, slot:'docs', body:file(text,changes) });
const list = async id => (await db.query(`SELECT id,slot,name,path,bytes,state,version,comment,'Справка' AS label
  FROM case_folder_files WHERE case_id=$1 ORDER BY version,name`,[id])).rows;
const status = code => e => e.status === code;
const receiver = sent => ({ async sendDocument(chat, doc) {
  const chunks = [];
  for await (const chunk of doc.source) chunks.push(chunk);
  sent.push({ chat, name:doc.filename, bytes:Buffer.concat(chunks) });
  return { message_id:sent.length, chat:{ id:Number(chat) } };
} });

test('same file retry is idempotent and a previous grant still reads the original bytes', async () => {
  const saved = await put(1,'first');
  assert.equal(saved.duplicate,false);
  assert.deepEqual(await put(1,'first'),{ ...saved, duplicate:true });
  const first = await list(1);
  await put(1,'second');
  assert.deepEqual((await list(1)).map(row => [row.version,row.state]),[[1,'superseded'],[2,'accepted']]);
  const sent = [], args = { caseId:1, actor:101, files:first, telegram:receiver(sent) };
  await send(db,args);
  assert.equal(sent[0].name,first[0].name);
  assert.deepEqual(sent[0].bytes,Buffer.from(file('first').base64,'base64'));
  await assert.rejects(send(db,{ ...args,caseId:2 }),status(409));
  await assert.rejects(send(db,{ ...args,actor:-1001 }),status(403));
  await db.query("UPDATE case_folder_files SET sha256='bad' WHERE id=$1",[saved.id]);
  await assert.rejects(send(db,{ ...args,zip:true }),status(409));
  assert.equal(sent.length,1);
});

test('returning keeps the old accepted file and accepting promotes only the latest reviewed set', async () => {
  const taskId = randomUUID(), params = {caseId:2,taskId};
  await put(2,'old');
  const first = await put(2,'draft',taskId);
  assert.deepEqual(await put(2,'draft',taskId),{ ...first,duplicate:true });
  await put(2,'newer',taskId);
  await review(db,{ ...params,accept:false,comment:'Нужна подпись' });
  assert.deepEqual((await list(2)).map(row => [row.state,row.comment]),
    [['accepted',''],['superseded',''],['returned','Нужна подпись']]);
  await put(2,'newer',taskId);
  await put(2,'signature',taskId,{ name:'Справка.pdf.sig', mime:'application/octet-stream' });
  await assert.rejects(review(db,{ ...params,caseId:3,accept:true }),status(409));
  await review(db,{ ...params,accept:true });
  const rows = await list(2);
  assert.deepEqual(rows.filter(f => f.state === 'accepted').map(f => f.version),[1,4]);
  assert.equal(rows.find(f => f.version === 1 && f.name === 'Справка.pdf').state,'superseded');
  await assert.rejects(review(db,{ ...params,accept:true }),status(409));
});

test('review does not overwrite a newer accepted version from the owner', async () => {
  const taskId = randomUUID();
  await put(3,'pending',taskId);
  await put(3,'already accepted');
  await assert.rejects(review(db,{caseId:3,taskId,accept:true}),status(409));
  assert.deepEqual((await list(3)).map(f => f.state),['review','accepted']);
});

test('rejects unsafe names, paths, extensions, malformed base64 and excessive sizes before saving', async () => {
  for (const name of ['../test.pdf','hidden.pdf.exe','A.pdf:copy.txt','nul.txt','x\n.pdf','evil\u202e.pdf',
    'file\\..\\name.txt','file.pdf ','LPT1.pdf','a'.repeat(260) + '.pdf','.служебное.txt']) {
    await assert.rejects(put(4,'data',null,{name,mime:''}),status(400));
  }
  for (const path of ['../x','one//two','.', '/absolute','C:/data','a\\b','dir/..','../','con','x'.repeat(900)]) {
    await assert.rejects(put(4,'data',null,{path}),status(400));
  }
  for (const base64 of ['', 'NaN!', 'aGk','YQ==\n','YR==']) {
    await assert.rejects(put(4,'data',null,{base64}),status(400));
  }
  await assert.rejects(put(4,'data',null,{mime:'image/png'}),status(400));
  await assert.rejects(put(4,'data',null,{base64:'A'.repeat(16 * 1024 * 1024 + 4)}),status(413));
  assert.deepEqual(await list(4),[]);
});

test('retries do not spend the case quota again, and all versions count towards the quota', async () => {
  const id = randomUUID(), value = file('same');
  let remaining = 0;
  const fake = {async query(sql) {
    if (sql.includes('ORDER BY version')) return {rows:[{id,version:2,state:'accepted',
      sha256:createHash('sha256').update(Buffer.from(value.base64,'base64')).digest('hex')}]};
    assert.match(sql,/SUM\(bytes\)[\s\S]+WHERE case_id=\$1\s*$/);
    return {rows:[{count:5,bytes:String(100*1024*1024 - remaining)}]};
  }};
  const params = {caseId:5,actor:101,slot:'docs'};
  assert.deepEqual(await upload(fake,{ ...params,body:value }),{id,duplicate:true});
  remaining = 2;
  await assert.rejects(upload(fake,{ ...params,body:file('different') }),status(413));
});

function unpack(buffer) {
  return new Promise((resolve,reject) => yauzl.fromBuffer(buffer,{lazyEntries:true},(error,archive) => {
    if (error) return reject(error);
    const entries = [];
    archive.on('error',reject);
    archive.on('end',()=>resolve(entries));
    archive.on('entry',entry=>archive.openReadStream(entry,(err,stream)=>{
      if (err) return reject(err);
      const chunks = [];
      stream.on('error',reject);
      stream.on('data',chunk => chunks.push(chunk));
      stream.on('end',()=>{ entries.push([entry.fileName,Buffer.concat(chunks)]); archive.readEntry(); });
    }));
    archive.readEntry();
  }));
}

test('ZIP preserves selected relative folders, never merges same basenames and omits unrelated files', async () => {
  await put(6,'one');
  await put(6,'two',null,{path:'Второй объект'});
  const selected = await list(6);
  await put(6,'excluded',null,{path:'Личное'});
  const sent = [];
  const params = {caseId:6,actor:101,org:'ООО "Сеть" / Магазин',zip:true,files:selected,telegram:receiver(sent)};
  await send(db,params);
  assert.equal(sent.length,1);
  assert.doesNotMatch(sent[0].name, /["\\/]/);
  assert.deepEqual(await unpack(sent[0].bytes),[
    ['Справка/Аренда/Первичные/Справка.pdf',Buffer.from(file('one').base64,'base64')],
    ['Справка/Второй объект/Справка.pdf',Buffer.from(file('two').base64,'base64')]]);
  await assert.rejects(send(db,{ ...params,files:[selected[0],selected[0]] }),status(409));
  await assert.rejects(send(db,{ ...params,authorize:async()=>false }),status(403));
  assert.equal(sent.length,1);
});

test('delivery requires a valid Telegram receipt for the expected private chat', async () => {
  await put(7,'value');
  for (const result of [null,{message_id:0},{message_id:4,chat:{id:99}}]) {
    const telegram = { sendDocument:async()=>result };
    await assert.rejects(send(db,{caseId:7,actor:101,files:await list(7),telegram}),status(502));
  }
});

test('a large ZIP is split at the Telegram budget and a revoked next part is never sent', async () => {
  const content = Buffer.alloc(12*1024*1024), sha256 = createHash('sha256').update(content).digest('hex');
  const files = Array.from({length:4},(_,i)=>({id:randomUUID(),name:i+'.txt',slot:'docs',path:'',bytes:content.length}));
  const fake = {async query(sql,[caseId,id]) { return {rows:[{...files.find(f=>f.id===id),sha256,content}]}; }};
  const sent = [], telegram = {async sendDocument(actor,doc) {
    let size = 0;
    for await (const chunk of doc.source) size += chunk.length;
    sent.push(size);
    return { message_id:sent.length };
  }};
  let checks = 0;
  await assert.rejects(send(fake,{caseId:8,actor:101,zip:true,files,telegram,authorize:async()=>++checks < 2}),status(403));
  assert.equal(checks,2);
  assert.equal(sent.length,1);
  assert.ok(sent[0] > 36*1024*1024 && sent[0] < 45*1024*1024);
});
