'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, randomUUID } = require('node:crypto');
const { createService, LAWYER, AUDITOR } = require('./e2e/helpers');

const MANAGER = 2001, READER = 3002, OTHER = 3003, UNAPPROVED = 3004, UNKNOWN_ROLE = 3005;
const previousAdmins = process.env.ADMIN_TG_IDS;
const requestPath = '/api/checklist/request';
const note = 'Рабочая запись '.repeat(45) + 'последняя строка';
let service;

before(async () => {
  process.env.ADMIN_TG_IDS = '';
  service = await createService({ master: true, privateChats: [MANAGER, 2002, AUDITOR, READER, OTHER, UNAPPROVED, UNKNOWN_ROLE] });
  await service.pool.query(`INSERT INTO staff(tg_id,name,username,role,approved) VALUES
    (3002,'Коллега','synthetic_reader','lawyer',true),
    (3003,'Другой сотрудник','synthetic_other','lawyer',true),
    (3004,'Не одобрен',null,'lawyer',false),
    (3005,'Неизвестная роль',null,'unknown',true)`);
});

after(async () => {
  await service?.close();
  if (previousAdmins === undefined) delete process.env.ADMIN_TG_IDS;
  else process.env.ADMIN_TG_IDS = previousAdmins;
  assert.equal(service?.egrnRequests.length, 0);
});

async function seed() {
  const data = {
    basis: 'Аренда', _stage: 'Сбор документов', _comment: note,
    fl_zapret: { s: 'yes', c: 'Проверить запрет <script>unsafe()</script>' },
    docs: { m: { 'Технический план': 'bad' }, other: 'Акт приёма' },
    _handoff: { fields: { comment: 'PRIVATE_HANDOFF' } },
    _lastClientAction: { id: 'PRIVATE_ACTION' }, privateExtra: 'PRIVATE_EXTRA'
  };
  const result = await service.pool.query(`INSERT INTO cases
    (lawyer_tg_id,lawyer_name,org,region,kind,service,checklist_key,created_by,data,client,phone,contacts,audit_text,comment)
    VALUES($1,'Юрист','Тестовый объект','МСК','Общепит','Получение','MSK_OBSH',$2,$3,
      'PRIVATE_CLIENT','PRIVATE_PHONE','[{"name":"PRIVATE_CONTACT"}]','PRIVATE_AUDIT','PRIVATE_MANAGER') RETURNING id`,
    [LAWYER, MANAGER, JSON.stringify(data)]);
  return result.rows[0].id;
}

// Use a signed Telegram launch, as received by an inline web_app button.
function initData(actor) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: actor }) });
  const body = Array.from(params, ([key, value]) => key + '=' + value).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update('synthetic-e2e-token').digest();
  params.set('hash', createHmac('sha256', secret).update(body).digest('hex'));
  return { 'X-Tg-Init': params.toString() };
}

async function request(path, actor, body, method = 'POST') {
  const auth = typeof actor === 'number' ? initData(actor) : actor;
  const response = await fetch(service.origin + path, {
    method, headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  const json = response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : null;
  return { status: response.status, headers: response.headers, text, json };
}

function success(result) {
  assert.equal(result.status, 200, result.text.slice(0, 250));
  assert.equal(result.json?.ok, true, result.text.slice(0, 250));
  return result.json;
}
function denied(result, statuses = [403]) {
  assert.ok(statuses.includes(result.status), 'Unexpected status ' + result.status + ' ' + result.text.slice(0, 250));
  assert.doesNotMatch(result.text, /PRIVATE_|последняя строка|synthetic_reader|Проверить запрет/);
}
const grant = (id, recipient = READER, actor = LAWYER) =>
  request(requestPath, actor, { case_id: id, action: 'share_grant', recipient: String(recipient), expectedShare: null });
const resend = (id, expectedShare) =>
  request(requestPath, LAWYER, { case_id: id, action: 'share_resend', recipient: String(READER), expectedShare });
const revoke = (id, expectedShare, actor = LAWYER) =>
  request(requestPath, actor, { case_id: id, action: 'share_revoke', recipient: String(READER), expectedShare });
const view = (id, share, actor = READER, body) =>
  request('/checklist/view?case_id=' + id + '&shared=' + share, actor, body);
async function list(id, actor = LAWYER) {
  return success(await request(requestPath, actor, { case_id: id, action: 'share_list' })).people;
}
const recipientStatus = async id => (await list(id)).find(person => person.id === String(READER));

test('share picker allows the owner and manager and lists only eligible colleagues', async () => {
  const id = await seed(), start = service.messages.length;
  const people = await list(id);
  assert.deepEqual(people.map(person => person.id).sort(), [AUDITOR, MANAGER, 2002, READER, OTHER].map(String).sort());
  const person = people.find(item => item.id === String(READER));
  assert.equal(person.role, 'lawyer');
  assert.equal(person.name, 'Коллега');
  assert.equal(person.share, null);
  assert.equal(person.notified, false);
  assert.equal((await list(id, MANAGER)).some(item => [LAWYER, MANAGER].includes(Number(item.id))), false);
  for (const actor of [OTHER, AUDITOR, UNAPPROVED, UNKNOWN_ROLE]) {
    denied(await request(requestPath, actor, { case_id: id, action: 'share_list' }));
    denied(await grant(id, READER, actor));
  }
  for (const recipient of [LAWYER, UNAPPROVED, UNKNOWN_ROLE, 99999]) {
    denied(await grant(id, recipient), [400, 403, 404, 409]);
  }
  denied(await grant(id, MANAGER, MANAGER), [400, 403, 404, 409]);
  denied(await grant(id, LAWYER, MANAGER), [400, 403, 404, 409]);
  assert.equal(service.messages.length, start);
  const added = success(await grant(id, AUDITOR, MANAGER));
  assert.equal((await view(id, added.share, AUDITOR)).status, 200);
});

test('one private invitation opens only the live checklist for the named Telegram user', async () => {
  const id = await seed(), start = service.messages.length;
  const added = success(await grant(id));
  assert.match(added.share, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
  assert.equal(added.notified, true);
  const person = await recipientStatus(id);
  assert.equal(person.share, added.share);
  assert.equal(person.notified, true);
  assert.equal(success(await grant(id)).share, added.share);
  assert.equal(service.messages.length, start + 1);
  const invitation = service.messages[start];
  assert.equal(invitation.method, 'sendMessage');
  const [chat, message, options] = invitation.args;
  assert.equal(String(chat), String(READER));
  assert.doesNotMatch(message, /PRIVATE_|Проверить запрет|последняя строка/);
  const url = new URL(options.reply_markup.inline_keyboard.flat()[0].web_app.url);
  assert.equal(url.origin, 'https://example.invalid');
  assert.equal(url.pathname, '/checklist');
  assert.deepEqual(Object.fromEntries(url.searchParams), { case_id: String(id), shared: added.share });
  assert.equal(url.hash, '');
  const boot = await request(url.pathname + url.search, {}, undefined, 'GET');
  assert.equal(boot.status, 200);
  assert.doesNotMatch(boot.text, /PRIVATE_|Проверить запрет|последняя строка/);
  const page = await view(id, added.share);
  assert.equal(page.status, 200, page.text.slice(0, 200));
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.headers.get('cache-control'), /no-store/);
  assert.equal(page.headers.get('x-lrs-checklist-view'), '1');
  for (const expected of ['Аренда', 'Проверить запрет', 'Акт приёма', 'последняя строка']) {
    assert.ok(page.text.includes(expected), 'Missing saved value: ' + expected);
  }
  assert.doesNotMatch(page.text, /PRIVATE_|_handoff|_lastClientAction|<script>unsafe\(\)<\/script>/);
});

test('refresh detects notes and pending reminders without a revision bump and stops after revocation', async () => {
  const id = await seed(), { share } = success(await grant(id));
  const refresh = version => view(id, share, READER, { refresh: true, version });
  const initial = success(await refresh(''));
  assert.match(initial.html, /последняя строка/);
  assert.equal(success(await refresh(initial.version)).html, undefined);
  await service.pool.query("UPDATE cases SET data=jsonb_set(data,'{_comment}',to_jsonb($2::text)) WHERE id=$1", [id, 'Изменено в приложении']);
  const noteChange = success(await refresh(initial.version));
  assert.match(noteChange.html, /Изменено в приложении/);
  assert.doesNotMatch(noteChange.html, /последняя строка|PRIVATE_/);
  await service.pool.query(`INSERT INTO case_reminders(case_id,text,remind_on,deadline,delivery,done)
    VALUES ($1,'Получить акт','2027-01-21','2027-01-22','{"test":"PRIVATE_RECEIPT"}',false),
           ($1,'PRIVATE_DONE','2027-01-22',null,'{}',true)`, [id]);
  const reminder = success(await refresh(noteChange.version));
  assert.match(reminder.html, /Получить акт/);
  assert.match(reminder.html, /22\.01\.2027/);
  assert.doesNotMatch(reminder.html, /PRIVATE_/);
  await service.pool.query("UPDATE case_reminders SET deadline='2027-01-27' WHERE case_id=$1 AND NOT done", [id]);
  const updated = success(await refresh(reminder.version));
  assert.match(updated.html, /27\.01\.2027/);
  assert.doesNotMatch(updated.html, /22\.01\.2027/);
  assert.equal((await service.pool.query('SELECT checklist_revision FROM cases WHERE id=$1', [id])).rows[0].checklist_revision, 0);
  success(await revoke(id, share));
  denied(await refresh(updated.version));
});

test('a forwarded invitation, a different case and an unrelated session cannot read the checklist', async () => {
  const id = await seed(), otherCase = await seed();
  const { share } = success(await grant(id));
  denied(await view(id, share, OTHER));
  denied(await view(otherCase, share));
  denied(await view(id, randomUUID()));
  denied(await view(id, share, {}), [401, 403]);
  const key = new URLSearchParams(service.keyQuery(READER));
  denied(await view(id, share, { 'X-Tg-U': key.get('u'), 'X-Tg-K': key.get('k') }), [401, 403]);
  denied(await view(id, share, { ...initData(OTHER), 'X-Tg-U': key.get('u'), 'X-Tg-K': key.get('k') }));
});

test('a reader has no case, save, print, document request, reminder or onward sharing permissions', async () => {
  const id = await seed(), { share } = success(await grant(id)), start = service.messages.length;
  assert.equal((await view(id, share)).status, 200);
  const body = { case_id: id };
  denied(await request('/checklist/view?case_id=' + id, READER));
  denied(await request('/checklist/view?case_id=' + id + '&sync=1', READER, { ...body, revision: 0, note: '' }));
  denied(await request('/api/checklist/save', READER, { ...body, expectedRevision: 0, data: { _comment: 'Изменено' } }));
  denied(await request('/api/checklist/printlink', READER, body));
  denied(await request('/api/checklist/reminders?case_id=' + id, READER, undefined, 'GET'));
  denied(await request(requestPath, READER, { ...body, missing: ['Договор'] }));
  denied(await request(requestPath, READER, { ...body, action: 'share_list' }));
  denied(await grant(id, OTHER, READER));
  denied(await revoke(id, share, READER));
  assert.equal(service.messages.length, start);
  const row = (await service.pool.query('SELECT data,checklist_revision FROM cases WHERE id=$1', [id])).rows[0];
  assert.equal(row.data._comment, note);
  assert.equal(row.checklist_revision, 0);
  assert.equal((await recipientStatus(id)).share, share);
});

test('revocation invalidates the invitation, and a delayed revoke cannot remove a newer grant', async () => {
  const id = await seed(), original = success(await grant(id));
  success(await revoke(id, original.share));
  assert.equal((await recipientStatus(id)).share, null);
  denied(await view(id, original.share));
  const next = success(await grant(id));
  assert.notEqual(next.share, original.share);
  denied(await revoke(id, original.share), [409]);
  denied(await resend(id, original.share), [409]);
  denied(await view(id, original.share));
  assert.equal((await view(id, next.share)).status, 200);
});

test('grant and revoke require an explicit expectedShare', async () => {
  const id = await seed(), body = { case_id: id, recipient: String(READER) };
  denied(await request(requestPath, LAWYER, { ...body, action: 'share_grant' }), [400, 409]);
  const { share } = success(await grant(id));
  denied(await request(requestPath, LAWYER, { ...body, action: 'share_revoke' }), [400, 409]);
  denied(await revoke(id, null), [400, 409]);
  assert.equal((await recipientStatus(id)).share, share);
});

test('an unsuccessful Telegram notification keeps the grant visible and retryable', async t => {
  const id = await seed(), start = service.messages.length;
  const telegram = require('../src/bot/instance').telegram;
  const mock = t.mock.method(telegram, 'sendMessage', async () => { throw new Error('Synthetic Telegram failure'); });
  const added = success(await grant(id));
  assert.equal(mock.mock.callCount(), 1);
  assert.equal(added.notified, false);
  const pending = await recipientStatus(id);
  assert.equal(pending.share, added.share);
  assert.equal(pending.notified, false);
  mock.mock.restore();
  const resent = success(await resend(id, added.share));
  assert.equal(resent.notified, true);
  assert.equal(resent.share, added.share);
  assert.equal(service.messages.length, start + 1);
  assert.equal((await recipientStatus(id)).notified, true);
  const url = new URL(service.messages[start].args[2].reply_markup.inline_keyboard[0][0].web_app.url);
  assert.equal(url.searchParams.get('shared'), added.share);
});

test('revoking the sender’s staff approval also closes the reader’s access on refresh', async () => {
  const id = await seed(), { share } = success(await grant(id, READER, MANAGER));
  const { version } = success(await view(id, share, READER, { refresh: true }));
  const start = service.messages.length;
  await service.pool.query('UPDATE staff SET approved=false WHERE tg_id=$1', [MANAGER]);
  try {
    denied(await view(id, share));
    denied(await view(id, share, READER, { refresh: true, version }));
    assert.equal((await recipientStatus(id)).share, null);
    denied(await resend(id, share), [409]);
    assert.equal(service.messages.length, start);
  } finally {
    await service.pool.query('UPDATE staff SET approved=true WHERE tg_id=$1', [MANAGER]);
  }
});

test('reassignment blocks prior invitations and grants by the previous lawyer', async () => {
  const id = await seed(), { share } = success(await grant(id)), start = service.messages.length;
  await service.pool.query('UPDATE cases SET lawyer_tg_id=3003 WHERE id=$1', [id]);
  denied(await view(id, share));
  denied(await grant(id, AUDITOR));
  assert.equal(service.messages.length, start);
});

test('returning an archived case to work never restores its old invitation', async () => {
  const id = await seed(), { share } = success(await grant(id));
  const change = (action, expectedRevision) => request('/checklist/view?case_id=' + id + '&manage=1', LAWYER,
    { action, expectedRevision, request_id: randomUUID() });
  success(await change('archive_client', 0));
  denied(await view(id, share));
  denied(await grant(id, OTHER), [409]);
  success(await change('restore_client', 1));
  denied(await view(id, share));
  assert.equal((await recipientStatus(id)).share, null);
  assert.notEqual(success(await grant(id)).share, share);
});

test('current staff approval and role are checked again when opening an existing invitation', async () => {
  const id = await seed(), { share } = success(await grant(id));
  try {
    await service.pool.query('UPDATE staff SET approved=false WHERE tg_id=$1', [READER]);
    denied(await view(id, share));
    await service.pool.query("UPDATE staff SET approved=true,role='unknown' WHERE tg_id=$1", [READER]);
    denied(await view(id, share));
  } finally {
    await service.pool.query("UPDATE staff SET approved=true,role='lawyer' WHERE tg_id=$1", [READER]);
  }
});

for (const [reason, change, restore] of [
  ['lawyer reassignment', 'UPDATE cases SET lawyer_tg_id=3003 WHERE id=$1', 'UPDATE cases SET lawyer_tg_id=3001 WHERE id=$1'],
  ['template change', "UPDATE cases SET checklist_key='TAB' WHERE id=$1", "UPDATE cases SET checklist_key='MSK_OBSH' WHERE id=$1"],
  ['archive without history', `UPDATE cases SET data=jsonb_set(data,'{_stage}','"Архив"') WHERE id=$1`,
    `UPDATE cases SET data=jsonb_set(data,'{_stage}','"Сбор документов"') WHERE id=$1`],
  ['reader approval withdrawal', 'UPDATE staff SET approved=false WHERE tg_id=3002', 'UPDATE staff SET approved=true WHERE tg_id=3002'],
  ['reader role change', "UPDATE staff SET role='auditor' WHERE tg_id=3002", "UPDATE staff SET role='lawyer' WHERE tg_id=3002"],
  ['sender approval withdrawal', 'UPDATE staff SET approved=false WHERE tg_id=2001', 'UPDATE staff SET approved=true WHERE tg_id=2001']
]) {
  test('reversing ' + reason + ' cannot revive an old checklist invitation', async () => {
    const id = await seed(), otherCase = await seed();
    const { share } = success(await grant(id, READER, MANAGER));
    const unaffected = success(await grant(otherCase, AUDITOR));
    const { version } = success(await view(id, share, READER, { refresh:true }));
    // Both updates may happen while the viewer is offline. No interim read is required.
    for (const sql of [change,restore]) await service.pool.query(sql, sql.includes('$1') ? [id] : []);
    await service.pool.query("UPDATE cases SET data=jsonb_set(data,'{_comment}',to_jsonb($2::text)) WHERE id=$1",
      [id,'Новая запись после восстановления']);
    denied(await view(id, share, READER, { refresh:true,version }));
    denied(await view(id, share));
    assert.equal((await recipientStatus(id)).share, null);
    assert.equal((await view(otherCase, unaffected.share, AUDITOR)).status, 200);
    assert.notEqual(success(await grant(id)).share, share);
  });
}
