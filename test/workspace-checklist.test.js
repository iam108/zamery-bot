'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { createService, LAWYER, AUDITOR } = require('./e2e/helpers');

let service, previousAdmins;
const digest = token => createHash('sha256').update(token).digest('base64url');

before(async () => {
  previousAdmins = process.env.ADMIN_TG_IDS;
  process.env.ADMIN_TG_IDS = LAWYER + ',2001';
  service = await createService({ master: true, privateChats: [2001, 3002] });
  await service.pool.query(require('../src/web/workspace').SESSION_DDL);
  await service.pool.query("INSERT INTO staff(tg_id,name,role,approved) VALUES(3002,'Other synthetic lawyer','lawyer',true),(3003,'Former lawyer','lawyer',false)");
});
after(async () => {
  await service?.close();
  if (previousAdmins === undefined) delete process.env.ADMIN_TG_IDS;
  else process.env.ADMIN_TG_IDS = previousAdmins;
});

async function session(actor = LAWYER) {
  const token = randomBytes(32).toString('base64url');
  await service.pool.query("INSERT INTO workspace_sessions(token_digest,staff_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '1 hour')", [digest(token), actor]);
  return token;
}
async function seed(owner = LAWYER) {
  return (await service.pool.query(`INSERT INTO cases(lawyer_tg_id,lawyer_name,org,address,region,kind,service,checklist_key,created_by,data,checklist_revision)
    VALUES($1,'Synthetic lawyer','Sensitive case','Synthetic address','МСК','Общепит','Получение','MSK_OBSH',2001,
      '{"_stage":"Сбор документов","_comment":"private-note"}',7) RETURNING id`, [owner])).rows[0].id;
}
const view = id => '/checklist/view?case_id=' + id;
const save = '/api/checklist/save', request = '/api/checklist/request', reminders = '/api/checklist/reminders';
const answers = id => ({ case_id:id, expectedRevision:7, expectedNote:'private-note', data:{ _stage:'Сбор документов', _comment:'Changed', basis:'Аренда' } });
async function call(token, id, path, body, method = 'POST', extra = {}) {
  const headers = { 'Content-Type':'application/json', 'Authorization':'Bearer ' + token, ...extra };
  if (id !== null) headers['X-Workspace-Case'] = String(id);
  const response = await fetch(service.origin + path, { method, headers, body:JSON.stringify(body) });
  const text = await response.text();
  if (response.status !== 200) assert.doesNotMatch(text, /private-note|Sensitive case/);
  assert.ok(!text.includes(token) && !text.includes(digest(token)));
  return { status:response.status, text, data:response.headers.get('Content-Type')?.includes('json') && JSON.parse(text), headers:response.headers };
}
async function row(id) {
  return (await service.pool.query('SELECT data,checklist_revision FROM cases WHERE id=$1', [id])).rows[0];
}

test('Mac checklist uses the assigned lawyer only, even when the Telegram identity is also an admin', async () => {
  const token = await session(), id = await seed();
  const response = await call(token, id, view(id));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-lrs-workspace-case'), String(id));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.text, /private-note/);
  const print = await call(token, id, '/api/checklist/printlink', { case_id:id });
  assert.equal(print.data.ok, true);
  assert.equal(new URL(print.data.url).searchParams.get('case_id'), String(id));
  assert.equal((await call(token, id, save, answers(id))).data.ok, true);
  assert.equal((await row(id)).data._comment, 'Changed');
  await service.pool.query('UPDATE cases SET lawyer_tg_id=3002 WHERE id=$1', [id]);
  assert.equal((await call(token, id, view(id))).status, 404);
  assert.equal((await call(token, id, save, answers(id))).status, 404);
  assert.equal((await call(await session(3002), id, view(id))).status, 200);
  await service.pool.query(`UPDATE cases SET data='{"_stage":"Архив"}',lawyer_tg_id=$2 WHERE id=$1`, [id, LAWYER]);
  assert.equal((await call(token, id, view(id))).status, 404);
  assert.equal((await call(token, id, view(id) + '&manage=1', { action:'archive_client' })).status, 404);
});

test('Mac can manage invitations for an assigned checklist without giving the reader Mac access to the case', async () => {
  const token = await session(), reader = await session(3002), id = await seed();
  const initial = await row(id), count = service.messages.length;
  const list = { case_id:id, action:'share_list' };
  const grant = { case_id:id, action:'share_grant', recipient:'3002', expectedShare:null };
  const person = async () => {
    const result = await call(token, id, request, list);
    assert.equal(result.status, 200, result.text);
    return result.data.people.find(item => item.id === grant.recipient);
  };
  assert.equal((await person()).share, null);
  const response = await call(token, id, request, grant);
  assert.equal(response.data.notified, true, response.text);
  const share = response.data.share;
  assert.ok(share);
  assert.equal((await person()).share, share);
  assert.equal(service.messages.length, count + 1);
  assert.equal(String(service.messages[count].args[0]), grant.recipient);
  const shared = view(id) + '&shared=' + share;
  const revoke = { ...grant, action:'share_revoke', expectedShare:share };
  // The invitation needs a Telegram launch even for a valid Mac account.
  for (const actor of [token, reader]) assert.equal((await call(actor, id, shared)).status, 400);
  for (const [path, body] of [[view(id)], [save, answers(id)], [request, list], [request, revoke]]) {
    assert.equal((await call(reader, id, path, body)).status, 404);
  }
  const snapshot = await call(reader, null, '/api/workspace/snapshot', undefined, 'GET');
  assert.equal(snapshot.status, 200);
  assert.ok(!snapshot.data.clients.some(client => client.id === String(id)));
  assert.equal((await call(token, id, request, revoke)).data.ok, true);
  assert.equal((await person()).share, null);
  assert.deepEqual(await row(id), initial);
  assert.equal(service.messages.length, count + 1);
});

test('Mac sharing rejects mismatched cases, foreign assignments and invalid sessions before sending', async () => {
  const token = await session(), id = await seed(), other = await seed(), foreign = await seed(3002);
  const revoked = await session(), count = service.messages.length;
  await service.pool.query('UPDATE workspace_sessions SET revoked_at=NOW() WHERE token_digest=$1', [digest(revoked)]);
  const grant = { case_id:id, action:'share_grant', recipient:'2001', expectedShare:null };
  for (const [actor, target, body, expected] of [
    [token, null, grant, 400], [token, other, grant, 400],
    [token, id, { ...grant, case_id:foreign }, 400], [token, foreign, { ...grant, case_id:foreign }, 404],
    [await session(3002), id, grant, 404], [await session(2001), id, grant, 403],
    [revoked, id, grant, 401], [randomBytes(32).toString('base64url'), id, grant, 401]
  ]) assert.equal((await call(actor, target, request, body)).status, expected);
  assert.equal((await call(token, id, request, grant, 'POST', { Authorization:'' })).status, 401);
  assert.equal((await call(token, id, request, grant, 'POST', { 'X-Tg-U':String(LAWYER) })).status, 401);
  assert.equal(service.messages.length, count);
});

test('Mac sharing rechecks a session revoked after authorization but before the grant transaction', async () => {
  const token = await session(), id = await seed(), count = service.messages.length;
  const connect = service.pool.connect;
  let revoked = false;
  service.pool.connect = async () => {
    if (!revoked) {
      revoked = true;
      await service.pool.query('UPDATE workspace_sessions SET revoked_at=NOW() WHERE token_digest=$1', [digest(token)]);
    }
    return connect();
  };
  const body = { case_id:id, action:'share_grant', recipient:'3002', expectedShare:null };
  try { assert.equal((await call(token, id, request, body)).status, 403); }
  finally { service.pool.connect = connect; }
  assert.equal(revoked, true);
  assert.equal(service.messages.length, count);
  const list = await call(await session(), id, request, { case_id:id, action:'share_list' });
  assert.ok(list.data.people.every(person => person.share === null));
});

test('Live checklist sync is a scoped, read-only delta including note-only changes without internal fields', async () => {
  const token = await session(), id = await seed(), url = view(id) + '&sync=1';
  const body = { case_id:id, revision:7, note:'private-note' };
  await service.pool.query(`UPDATE cases SET data=data || '{"_handoff":{"sensitive":"secret"},"_lastClientAction":{"actor":1},"_workspaceNote":true}' WHERE id=$1`, [id]);
  const original = await row(id);
  const idle = await call(token, id, url, body);
  assert.deepEqual(idle.data, { ok:true, changed:false });
  assert.equal(idle.headers.get('cache-control'), 'no-store');
  const changed = await call(token, id, url, { ...body, note:'' });
  assert.equal(changed.data.revision,7);
  assert.deepEqual(changed.data.data, { _stage:'Сбор документов', _comment:'private-note' });
  assert.deepEqual(await row(id), original);
  assert.equal((await call(token, id, url, { ...body, case_id:id+1 })).status,400);
  assert.equal((await call(token, id, url + '&setup=1', body)).status,400);
  assert.equal((await call(token, id, url, { ...body, revision:-1 })).status,400);
  await service.pool.query('UPDATE cases SET lawyer_tg_id=3002 WHERE id=$1',[id]);
  assert.equal((await call(token, id, url, body)).status,404);
  assert.equal((await call(await session(2001), id, url, body)).status,403);
});

test('Revocation, session expiry, manager read-only and unapproved staff apply on each request', async () => {
  const id = await seed(), manager = await session(2001), revoked = await session(), expired = await session();
  await service.pool.query('UPDATE workspace_sessions SET revoked_at=NOW() WHERE token_digest=$1', [digest(revoked)]);
  await service.pool.query('UPDATE workspace_sessions SET expires_at=NOW() WHERE token_digest=$1', [digest(expired)]);
  for (const token of [revoked, expired, await session(3003), await session(AUDITOR), randomBytes(32).toString('base64url')]) {
    assert.equal((await call(token, id, view(id))).status, 401);
    assert.equal((await call(token, id, save, answers(id))).status, 401);
  }
  assert.equal((await call(manager, id, view(id))).data.code, 'read_only');
  assert.equal((await call(manager, id, save, answers(id))).status, 403);
  assert.equal((await row(id)).checklist_revision, 7);
});

test('Method, path, header, query and body must all select the one intended case', async () => {
  const token = await session(), id = await seed(), other = await seed(), count = service.messages.length;
  for (const [path, method] of [['/api/order','POST'], ['/api/handoff','GET'], ['/api/reports','GET'],
    ['/api/checklist/save/','POST'], [view(id),'GET'], [save,'PUT'], ['/api/checklist/unknown','POST']]) {
    assert.equal((await call(token, id, path, undefined, method)).status, 401, path);
  }
  assert.equal((await call(token, id, view(id), undefined, 'POST', { 'X-Tg-U':String(LAWYER) })).status, 401);
  for (const value of [null, 0, '0' + id, '1.0', '2147483648', '1,2']) {
    assert.equal((await call(token, value, view(id))).status, 400, String(value));
  }
  for (const [path, body, method] of [
    [view(other)], [view(id) + '&case_id=' + id], [view(id) + '&setup=1&manage=1'],
    [view(id) + '&setup=1', {}], [view(id) + '&setup=1', { case_id:other }], [view(id) + '&manage=1', { action:'restore_client' }],
    [save, answers(other)], [save, answers([id])], [save + '?case_id=' + other, answers(id)],
    ['/api/checklist/printlink', { case_id:other }], [reminders + '?case_id=' + other, undefined, 'GET'],
    [request, { case_id:other, missing:['Synthetic'] }], [request, { action:'get_rework', case_id:other }],
    [request, { action:'return_for_rework', case_id:other, request_id:randomUUID(), reason:'Synthetic' }],
    [request, { action:'resolve_rework', case_id:id }], [reminders, { case_id:other }],
    [reminders + '/done', { id:[1] }], [reminders, { action:'deadline', case_id:id, id:'1x' }],
  ]) assert.equal((await call(token, id, path, body, method)).status, 400, path);
  assert.equal((await call(token, id, save, answers(id), 'POST', { 'Content-Type':'text/plain' })).status, 400);
  assert.equal((await call(token, id, save, 'invalid')).data.code, 'invalid_body');
  assert.equal((await row(other)).checklist_revision, 7);
  assert.equal((await row(id)).checklist_revision, 7);
  assert.equal(service.messages.length, count);
});

test('A reminder cannot be moved, rescheduled or completed from a different open client, even of the same lawyer', async () => {
  const token = await session(), id = await seed(), other = await seed();
  const created = await call(token, id, reminders, { case_id:id, request_id:randomUUID(), date:'2090-02-01', text:'Test' });
  assert.equal(created.data.ok, true);
  const task = created.data.id, done = reminders + '/done';
  const deadline = { action:'deadline', case_id:other, id:task, expectedDeadline:null, deadline:'2090-02-03' };
  assert.equal((await call(token, other, reminders, deadline)).status, 404);
  assert.equal((await call(token, other, done, { id:task })).status, 404);
  assert.equal((await call(token, id, done, { id:task, case_id:other })).status, 400);
  const list = await call(token, id, reminders + '?case_id=' + id, undefined, 'GET');
  assert.deepEqual(list.data.items.map(r => [r.id, r.deadline]), [[task, null]]);
  assert.equal((await call(token, id, reminders, { ...deadline, case_id:id })).data.ok, true);
  assert.equal((await call(token, id, done, { id:task })).data.ok, true);
});

for (const change of ['session revoked', 'lawyer changed']) test('Save rechecks access during the write if ' + change, async () => {
  const token = await session(), id = await seed(), initial = await row(id);
  const query = service.pool.query;
  let hit = false;
  service.pool.query = async (sql, args) => {
    if (!hit && sql.includes('UPDATE cases SET data=')) {
      hit = true;
      if (change === 'session revoked') await query('UPDATE workspace_sessions SET revoked_at=NOW() WHERE token_digest=$1', [digest(token)]);
      else await query('UPDATE cases SET lawyer_tg_id=3002 WHERE id=$1', [id]);
    }
    return query(sql, args);
  };
  try { assert.equal((await call(token, id, save, answers(id))).status, 403); }
  finally { service.pool.query = query; }
  assert.equal(hit, true);
  assert.deepEqual(await row(id), initial);
});

test('Revocation between authorization and the rework transaction does not send anything', async () => {
  const token = await session(), id = await seed(), count = service.messages.length;
  const connect = service.pool.connect;
  let hit = false;
  service.pool.connect = async () => {
    if (!hit) {
      hit = true;
      await service.pool.query('UPDATE workspace_sessions SET revoked_at=NOW() WHERE token_digest=$1', [digest(token)]);
    }
    return connect();
  };
  const body = { case_id:id, action:'return_for_rework', request_id:randomUUID(), reason:'Synthetic rework details' };
  try { assert.equal((await call(token, id, request, body)).status, 403); }
  finally { service.pool.connect = connect; }
  assert.equal(hit, true);
  assert.equal(service.messages.length, count);
  assert.equal(service.egrnRequests.length, 0);
});

function macFolderParts(caseId, bytes) {
  const data = bytes.toString('base64'), size = 2800000, parts = Math.ceil(data.length / size);
  const fields = { action:'folder_upload', case_id:caseId, slot:'other', name:'Договор.pdf',
    path:'Клиент/Аренда', mime:'application/pdf', uploadId:randomUUID(), parts };
  assert.ok(Buffer.byteLength(JSON.stringify({ ...fields, base64:data })) > 4 * 1024 * 1024);
  return Array.from({length:parts},(_,index) => {
    const body = { ...fields, index, base64:data.slice(index * size, (index + 1) * size) };
    assert.ok(Buffer.byteLength(JSON.stringify(body)) < 4 * 1024 * 1024);
    return body;
  });
}

test('Mac folder assembles a large document once for the assigned lawyer without exposing bytes or editing answers', async () => {
  const id = await seed(3002), token = await session(3002), initial = await row(id), count = service.messages.length;
  const bytes = Buffer.concat([Buffer.from('%PDF-1.6\n'),randomBytes(4200000)]);
  const [first, middle, last] = macFolderParts(id, bytes);
  const post = body => call(token, id, request, body);
  const list = () => post({ case_id:id, action:'folder_list' });
  assert.equal((await list()).data.mode,'owner');
  assert.deepEqual((await post(first)).data,{ ok:true,partial:true });
  assert.equal((await post(last)).status,409);
  assert.equal((await post({ ...middle, path:'Чужая папка' })).status,409);
  assert.deepEqual((await post(middle)).data,{ ok:true,partial:true });
  assert.deepEqual((await list()).data.files,[]);
  const result = await post(last);
  assert.equal(result.status,200,result.text);
  assert.equal(result.data.duplicate,false);
  assert.equal((await post(last)).status,409);
  const folder = await list();
  assert.equal(folder.data.files.length,1);
  assert.doesNotMatch(folder.text,/base64|content|sha256|private-note/);
  const file = folder.data.files[0];
  assert.equal(file.id,result.data.id);
  assert.equal(file.bytes,bytes.length);
  assert.equal(file.path,first.path);
  assert.equal(file.state,'accepted');
  const stored = await service.pool.query('SELECT content FROM case_folder_files WHERE case_id=$1 AND id=$2',[id,file.id]);
  assert.ok(bytes.equals(stored.rows[0].content));
  assert.deepEqual(await row(id),initial);
  assert.equal(service.messages.length,count);
});

test('Mac folder refuses foreign roles, mismatched cases, Telegram-only actions and continuation after session revocation', async () => {
  const token = await session(), id = await seed(), other = await seed(), count = service.messages.length;
  const [first, last] = macFolderParts(id,Buffer.concat([Buffer.from('%PDF-1.6\n'),Buffer.alloc(3200000,65)]));
  const list = { case_id:id,action:'folder_list' };
  const upload = { case_id:id, action:'folder_upload', slot:'other', name:'Договор.txt',
    path:'', mime:'text/plain', base64:Buffer.from('Synthetic').toString('base64') };
  for (const [actor, target, body, expected] of [
    [await session(3002),id,list,404], [await session(2001),id,upload,403],
    [token,other,upload,400], [token,id,{...list,token:randomUUID()},403],
    [token,id,{...list,action:'folder_ordered'},400]
  ]) assert.equal((await call(actor,target,request,body)).status,expected);
  assert.equal((await call(token,id,request,first)).data.partial,true);
  assert.equal((await call(token,other,request,{...last,case_id:other})).status,409);
  // Revoke between the bridge's check and the folder transaction for the final part.
  const connect = service.pool.connect;
  let revoked = false;
  service.pool.connect = async () => {
    if (!revoked) {
      revoked = true;
      await service.pool.query('UPDATE workspace_sessions SET revoked_at=NOW() WHERE token_digest=$1',[digest(token)]);
    }
    return connect();
  };
  try { assert.equal((await call(token,id,request,last)).status,403); }
  finally { service.pool.connect = connect; }
  assert.equal(revoked,true);
  assert.equal((await call(token,id,request,last)).status,401);
  const fresh = await session();
  assert.equal((await call(fresh,id,request,last)).status,409);
  assert.deepEqual((await call(fresh,id,request,list)).data.files,[]);
  assert.equal(service.messages.length,count);
});
