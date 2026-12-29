'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { chromium } = require('playwright');
const { createService, openPage, until, LAWYER } = require('./helpers');

let service, browser;
before(async () => {
  service = await createService({ master: true, privateChats: [2001] });
  process.env.WEBAPP_URL = service.origin;
  await service.pool.query(require('../../src/web/workspace').SESSION_DDL);
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await service?.close();
});

async function pair(user = LAWYER) {
  const token = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(token).digest('base64url');
  const expiry = (Math.floor(Date.now() / 1000) + 300).toString(36);
  assert.equal(await require('../../src/web/workspace').approvePairing(service.pool, user, 'mac_' + digest + '_' + expiry), true);
  return token;
}

async function seed(ready = true) {
  const profile = ready ? ['МСК', 'Общепит', 'Получение', 'MSK_OBSH'] : [null, null, null, null];
  const data = { _stage: 'Сбор документов', _comment: 'Черновик юриста', _handoff: { private: 'Synthetic transfer checkpoint' } };
  const { rows } = await service.pool.query(
    `INSERT INTO cases(lawyer_tg_id,lawyer_name,org,address,region,kind,service,checklist_key,created_by,data)
     VALUES($1,'Synthetic lawyer','Synthetic Mac case','Москва',$2,$3,$4,$5,2001,$6) RETURNING id`,
    [LAWYER, ...profile, JSON.stringify(data)]);
  return rows[0].id;
}
async function stored(id) {
  return (await service.pool.query('SELECT data,checklist_key,checklist_revision FROM cases WHERE id=$1', [id])).rows[0];
}
function headers(token, id) {
  return { Authorization: 'Bearer ' + token, 'X-Workspace-Case': String(id) };
}
async function snapshot(token) {
  const response = await fetch(service.origin + '/api/workspace/snapshot', { headers: { Authorization: 'Bearer ' + token } });
  assert.equal(response.status, 200);
  return response.json();
}

// Emulate the native transport outside the document. The actual POST response
// and inline application code run in a browser without Telegram launch data.
async function desktop(t, id, token, failReminders = false) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const errors = [], blocked = [];
  t.after(async () => {
    await page.unrouteAll({ behavior: 'wait' });
    await context.unrouteAll({ behavior: 'wait' });
    await context.close();
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, []);
    assert.equal(service.egrnRequests.length, 0);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  const entry = service.origin + '/checklist/view?case_id=' + id;
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== service.origin || (url.pathname !== '/checklist/view' && !url.pathname.startsWith('/api/checklist/'))) {
      blocked.push(url.pathname);
      return route.abort('blockedbyclient');
    }
    if (failReminders && url.pathname === '/api/checklist/reminders') {
      failReminders = false;
      return route.abort();
    }
    const auth = headers(token, id);
    if (request.isNavigationRequest() && request.url() === entry) {
      const response = await route.fetch({ method: 'POST', headers: auth, postData: {}, maxRedirects: 0 });
      return route.fulfill({ response });
    }
    return route.continue({ headers: { ...request.headers(), ...auth } });
  });
  const result = await page.goto(entry, { waitUntil: 'domcontentloaded' });
  assert.equal(result.status(), 200);
  assert.equal(await result.headerValue('x-lrs-workspace-case'), String(id));
  assert.equal(await result.headerValue('x-lrs-checklist-view'), '1');
  assert.equal(await page.locator('html').getAttribute('data-workspace'), 'mac');
  assert.equal(await page.locator('script[src]').count(), 0);
  const html = await page.content();
  assert.ok(!html.includes(token) && !html.includes('Synthetic transfer checkpoint'));
  assert.equal(await page.evaluate(() => !!window.fetch.__tg), false);
  return page;
}

async function telegram(t, id) {
  const visit = await openPage(browser, service, LAWYER, { pathname: '/checklist?case_id=' + id });
  t.after(async () => {
    await visit.context.close();
    assert.deepEqual(visit.errors, []);
    assert.deepEqual(visit.blocked, []);
  });
  await visit.page.locator('#lawyer-note').waitFor();
  return visit.page;
}

const button = (locator, name) => locator.getByRole('button', { name, exact: true });
const item = (page, label) => page.locator('#list .row').filter({ has: page.getByText(label, { exact: true }) });
const isSync = response => response.url().endsWith('&sync=1');

async function sync(page, event = 'focus') {
  const [response] = await Promise.all([
    page.waitForResponse(isSync),
    page.evaluate(name => (name === 'focus' ? window : document).dispatchEvent(new Event(name)), event)
  ]);
  assert.equal(response.status(), 200);
  return response.json();
}

test('Already open Telegram and Mac forms sync answers, stages and note-only edits without a reload or extra save', { timeout: 60000 }, async t => {
  const id = await seed(), token = await pair(), mac = await desktop(t,id,token), tg = await telegram(t,id);
  let writes = 0;
  for (const page of [mac,tg]) {
    page.on('request', request => { if (request.url().endsWith('/api/checklist/save')) writes++; });
    await page.evaluate(() => { window.originalDocument = true; });
  }
  await tg.locator('#g-passport .gh').click();
  await tg.evaluate(() => {
    window.scrollTo(0,320);
    // Capture the position immediately after sync, before a later animation
    // frame could mask the jump caused by inserting the stage history.
    const history = document.getElementById('case-history');
    const observer = new MutationObserver(() => {
      if (history.hidden) return;
      window.scrollAfterSync = window.scrollY;
      observer.disconnect();
    });
    observer.observe(history, { attributes:true, attributeFilter:['hidden'] });
  });
  await button(mac.locator('#g-passport'),'Собственность').click();
  await button(mac.locator('#g-stage'),'Подано').click();
  await mac.locator('#lawyer-note').fill('Из приложения');
  await mac.locator('#st').click();
  await mac.locator('#st.ok').waitFor();
  const changes = await sync(tg, 'visibilitychange');
  assert.equal(changes.changed, true);
  assert.ok(changes.events.length && !('actor' in changes.events[0]));
  await tg.waitForFunction(() => document.querySelector('#lawyer-note').value === 'Из приложения');
  assert.equal(await tg.locator('#g-passport .sg.on').textContent(),'Собственность');
  assert.equal(await tg.locator('#g-stage .sg.on').textContent(),'Подано');
  assert.equal(await tg.locator('#case-history li').count(),1);
  assert.equal(await tg.locator('#g-passport.closed').count(),1);
  assert.equal(await tg.evaluate(() => window.scrollAfterSync),320);
  assert.equal(await tg.evaluate(() => window.scrollY),320);
  await tg.locator('#lawyer-note').fill('Из Telegram');
  await tg.locator('#st').click();
  await tg.locator('#st.ok').waitFor();
  const note = await sync(mac);
  assert.equal(note.revision,changes.revision);
  await mac.waitForFunction(() => document.querySelector('#lawyer-note').value === 'Из Telegram');
  assert.deepEqual(await sync(mac),{ ok:true, changed:false });
  assert.equal(await mac.evaluate(() => window.lrsFlush()), true);
  for (const page of [mac,tg]) assert.equal(await page.evaluate(() => window.originalDocument), true);
  assert.equal(writes,2);
});

for (const changedNote of [false, true]) test('Lost checklist ACK after Mac note sync: ' +
  (changedNote ? 'keep a genuine note conflict' : 'recognize an already saved draft'), { timeout: 30000 }, async t => {
  const id = await seed(), token = await pair(), tg = await telegram(t,id);
  async function editNote(expectedNote, note) {
    const response = await fetch(service.origin + '/api/workspace/cases/' + id + '/note', {
      method:'PATCH', headers:{ 'Content-Type':'application/json', Authorization:'Bearer ' + token },
      body:JSON.stringify({ note, expectedNote })
    });
    assert.equal(response.status,200);
  }
  await editNote('Черновик юриста','Из карточки Mac');
  assert.equal((await sync(tg)).changed,true);
  await tg.waitForFunction(() => document.querySelector('#lawyer-note').value === 'Из карточки Mac');
  let committed = false;
  await tg.route('**/api/checklist/save', async route => {
    // Drop the first acknowledgement and any close-time retries.
    if (!committed) {
      const response = await route.fetch();
      committed = (await response.json()).ok;
    }
    return route.abort();
  });
  await button(tg.locator('#g-passport'),'Собственность').click();
  await tg.locator('#st').click();
  await tg.locator('#st.err').waitFor();
  assert.equal(committed,true);
  assert.equal((await stored(id)).data.basis,'Собственность');
  if (changedNote) await editNote('Из карточки Mac','Новая заметка');
  await tg.reload();
  await tg.locator('#st.err,#st.ok').waitFor();
  const draft = await tg.evaluate(id => localStorage.getItem('zamery_cl_' + id),id);
  if (changedNote) {
    assert.match(await tg.locator('#st').innerText(),/изменился в другом окне/);
    assert.equal(JSON.parse(draft).d._comment,'Из карточки Mac');
    assert.equal((await stored(id)).data._comment,'Новая заметка');
  } else {
    assert.equal(await tg.locator('#st').innerText(),'Сохранено');
    assert.equal(await tg.locator('#lawyer-note').inputValue(),'Из карточки Mac');
    assert.equal(draft,null);
  }
});

test('Only visible idle forms poll every 25 seconds, with a remote archive switching Telegram to read-only', { timeout: 60000 }, async t => {
  const id = await seed(), token = await pair(), mac = await desktop(t,id,token), tg = await telegram(t,id);
  await tg.clock.install();
  await tg.reload();
  await tg.getByPlaceholder('О чём напомнить').waitFor();
  let polls = 0;
  tg.on('request', request => { if (isSync(request)) polls++; });
  await tg.evaluate(() => Object.defineProperty(document,'visibilityState',{ value:'hidden', configurable:true }) && true);
  await tg.clock.fastForward(25001);
  await tg.evaluate(() => delete document.visibilityState);
  await tg.locator('#lawyer-note').focus();
  await tg.clock.fastForward(25001);
  assert.equal(polls,0);
  await tg.locator('#lawyer-note').blur();
  // The actual Mac bridge closes on archive. A fallback location.reload()
  // would race teardown and issue an unauthorized request for a closed case.
  await mac.evaluate(() => { window.lrsReload = archived => { window.archived = archived; }; });
  await button(mac.locator('#g-stage'),'Архив').click();
  await button(mac.locator('#archive-prompt'),'Убрать в архив').click();
  await mac.waitForFunction(() => window.archived === true);
  assert.equal((await stored(id)).data._stage,'Архив');
  await Promise.all([tg.waitForResponse(isSync),tg.clock.fastForward(25001)]);
  await tg.locator('#lawyer-note[readonly]').waitFor();
  assert.match(await tg.locator('#st').innerText(),/Архив/);
  await tg.clock.fastForward(50001);
  assert.equal(polls,1);
});

test('A delayed poll cannot replace a focused draft or reset the conflict baseline', { timeout: 60000 }, async t => {
  const id = await seed(), token = await pair(), mac = await desktop(t,id,token), tg = await telegram(t,id);
  await button(tg.locator('#g-passport'),'Собственность').click();
  await tg.locator('#st').click();
  await tg.locator('#st.ok').waitFor();
  let release, held = false;
  const gate = new Promise(resolve => { release = resolve; });
  await mac.route('**/checklist/view?*&sync=1', async route => {
    const response = await route.fetch({ headers:{ ...route.request().headers(), ...headers(token,id) }, maxRedirects:0 });
    held = true;
    await gate;
    return route.fulfill({ response });
  }, { times:1 });
  const reading = sync(mac);
  try {
    await until(() => held,'The read response must be held');
    await button(mac.locator('#g-passport'),'Аренда').click();
    await mac.locator('#lawyer-note').fill('Локальный черновик');
  } finally { release(); }
  assert.equal((await reading).changed,true);
  assert.equal(await mac.evaluate(() => window.lrsFlush()),false);
  assert.equal(await mac.locator('#lawyer-note').inputValue(),'Локальный черновик');
  assert.equal(await mac.evaluate(() => document.activeElement.id),'lawyer-note');
  assert.equal((await stored(id)).data.basis,'Собственность');
  assert.match(await mac.locator('#st').innerText(),/изменился в другом окне/);
});

test('A Telegram deadline edit and completion reach an idle Mac checklist without an answer save', { timeout: 30000 }, async t => {
  const id = await seed(), token = await pair();
  await service.pool.query("INSERT INTO case_reminders(case_id,text,remind_on,deadline,created_by) VALUES($1,'Synthetic task','2090-02-01','2090-02-02',$2)", [id, LAWYER]);
  const mac = await desktop(t, id, token), tg = await telegram(t, id);
  const row = mac.locator('.remrow'), source = tg.locator('.remrow');
  await row.getByText('Выполнить до 02.02.2090', { exact:true }).waitFor();
  await source.getByText('Изменить срок', { exact:true }).click();
  await source.getByLabel('Выполнить до', { exact:true }).fill('2090-02-09');
  await button(source, 'Сохранить срок').click();
  await source.getByText('Выполнить до 09.02.2090', { exact:true }).waitFor();
  assert.equal((await snapshot(token)).tasks.find(task => task.clientID === String(id)).deadline, '2090-02-09');
  await sync(mac);
  await row.getByText('Выполнить до 09.02.2090', { exact:true }).waitFor({ timeout:3000 });
  assert.deepEqual(await sync(mac), { ok:true, changed:false });
  await source.locator('.remx').click();
  await source.waitFor({ state:'detached' });
  await sync(mac, 'visibilitychange');
  await row.waitFor({ state:'detached', timeout:3000 });
  assert.equal((await stored(id)).checklist_revision, 0);
});

test('A delayed background reminder list cannot replace the deadline being edited', { timeout: 30000 }, async t => {
  const id = await seed(), token = await pair();
  await service.pool.query("INSERT INTO case_reminders(case_id,text,remind_on,deadline,created_by) VALUES($1,'First','2090-02-01','2090-02-02',$2)", [id, LAWYER]);
  const mac = await desktop(t, id, token);
  const rows = mac.locator('.remrow');
  await rows.first().waitFor();
  await service.pool.query("INSERT INTO case_reminders(case_id,text,remind_on,created_by) VALUES($1,'Second','2090-03-01',$2)", [id, LAWYER]);
  let release, held = false;
  const gate = new Promise(resolve => { release = resolve; });
  const url = service.origin + '/api/checklist/reminders?case_id=' + id;
  await mac.route(url, async route => {
    const response = await route.fetch({ headers:headers(token, id), maxRedirects:0 });
    held = true;
    await gate;
    await route.fulfill({ response });
  }, { times:1 });
  const field = rows.first().getByLabel('Выполнить до', { exact:true });
  let pending;
  try {
    assert.equal((await sync(mac)).remindersChanged, true);
    await until(() => held, 'The changed reminder list is still in flight');
    await rows.first().getByText('Изменить срок', { exact:true }).click();
    await field.fill('2090-02-08');
    pending = mac.waitForResponse(url);
  } finally { release(); }
  await (await pending).finished();
  await mac.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
  assert.equal(await field.inputValue(), '2090-02-08');
  await button(rows.first(), 'Сохранить срок').click();
  await rows.first().getByText('Выполнить до 08.02.2090', { exact:true }).waitFor();
  await sync(mac);
  await rows.nth(1).getByText('Second').waitFor();
  assert.equal((await snapshot(token)).tasks.find(task => task.clientID === String(id)).deadline, '2090-02-08');
});

test('Mac checklist autosaves real answers and notes, updates the workspace and opens identically in Telegram', { timeout: 60000 }, async t => {
  const id = await seed(), token = await pair(), mac = await desktop(t, id, token);
  await button(mac.locator('#g-passport'), 'Аренда').click();
  const act = item(mac, 'Акт приёма-передачи');
  await button(act, 'Проблема').click();
  await act.getByPlaceholder('Что не так?').fill('Нужна вторая страница');
  await mac.locator('#lawyer-note').fill('Проверить договор с клиентом');
  await mac.locator('#st.ok').waitFor();
  assert.equal(await mac.locator('#st').innerText(), 'Сохранено');
  assert.equal((await stored(id)).data.basis, 'Аренда');
  assert.equal((await stored(id)).data._handoff.private, 'Synthetic transfer checkpoint');
  const client = (await snapshot(token)).clients.find(c => c.id === String(id));
  assert.equal(client.note, 'Проверить договор с клиентом');
  const issue = client.checklistSections.flatMap(s => s.items).find(i => i.title === 'Акт приёма-передачи');
  assert.equal(issue.state, 'attention');
  assert.match(issue.value, /Нужна вторая страница/);
  const tg = await telegram(t, id);
  assert.equal(await item(tg, 'Акт приёма-передачи').getByPlaceholder('Что не так?').inputValue(), 'Нужна вторая страница');
  assert.equal(await tg.locator('#lawyer-note').inputValue(), client.note);
  assert.equal(await tg.locator('#pnum').innerText(), String(client.done));

  await button(item(tg, 'Акт приёма-передачи'), 'Ок').click();
  await tg.locator('#st').click();
  await tg.locator('#st.ok').waitFor();
  await mac.reload();
  await item(mac, 'Акт приёма-передачи').locator('.sg.v-ok.on').waitFor();
});

test('Mac close waits for the last edit made while an earlier save was in flight', { timeout: 60000 }, async t => {
  const id = await seed(), token = await pair(), mac = await desktop(t, id, token);
  let release, held = false;
  const gate = new Promise(resolve => { release = resolve; });
  await mac.route(service.origin + '/api/checklist/save', async route => {
    const response = await route.fetch({ headers: { ...route.request().headers(), ...headers(token, id) }, maxRedirects: 0 });
    held = true;
    await gate;
    return route.fulfill({ response });
  }, { times: 1 });
  try {
    await mac.locator('#lawyer-note').fill('Первая правка');
    await mac.locator('#st').click();
    await until(() => held, 'The first save must reach the server');
    assert.equal((await stored(id)).data._comment, 'Первая правка');
    await mac.locator('#lawyer-note').fill('Последняя правка перед закрытием');
    await mac.evaluate(() => { window.closing = window.lrsFlush(); });
  } finally { release(); }
  assert.equal(await mac.evaluate(() => window.closing), true);
  assert.equal((await stored(id)).data._comment, 'Последняя правка перед закрытием');
});

test('Mac cannot overwrite a newer Telegram edit or save from a revoked session', { timeout: 60000 }, async t => {
  const id = await seed(), token = await pair(), mac = await desktop(t, id, token);
  const tg = await telegram(t, id);
  await button(tg.locator('#g-passport'), 'Собственность').click();
  await tg.locator('#st').click();
  await tg.locator('#st.ok').waitFor();
  const current = await stored(id);
  assert.equal(current.data.basis, 'Собственность');
  await button(mac.locator('#g-passport'), 'Аренда').click();
  assert.equal(await mac.evaluate(() => window.lrsFlush()), false);
  assert.match(await mac.locator('#st').innerText(), /изменился в другом окне/);
  assert.deepEqual(await stored(id), current);
  await mac.evaluate(() => {
    window.lrsRecovery = async json => { window.recovery = JSON.parse(json); return !!window.allowSave; };
    window.lrsReload = archived => { window.archived = archived; };
  });
  await mac.locator('#st').click();
  assert.equal(await mac.evaluate(() => window.recovery.data.basis), 'Аренда');
  assert.equal(await mac.evaluate(() => window.archived), undefined, 'Cancel keeps the draft open');
  await mac.evaluate(() => { window.allowSave = true; });
  await mac.locator('#st').click();
  assert.equal(await mac.evaluate(() => window.archived), false, 'Saving a copy allows reloading the current case');

  const other = await desktop(t, id, token);
  const logout = await fetch(service.origin + '/api/workspace/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
  assert.equal(logout.status, 200);
  await other.locator('#lawyer-note').fill('Не сохранять после выхода');
  const refused = other.waitForResponse(r => r.url().endsWith('/api/checklist/save'));
  assert.equal(await other.evaluate(() => window.lrsFlush()), false);
  assert.equal((await refused).status(), 401);
  assert.deepEqual(await stored(id), current);
});

test('Mac print uses the last note and a signed browser URL without workspace credentials', { timeout: 60000 }, async t => {
  const id = await seed(), token = await pair(), mac = await desktop(t, id, token);
  const print = url => url.origin === service.origin && url.pathname === '/checklist' && url.searchParams.get('print') === '1';
  await mac.route(print, route => route.continue());
  await mac.locator('#lawyer-note').fill('Новая заметка для печати');
  const [request] = await Promise.all([mac.waitForRequest(req => print(new URL(req.url()))), mac.locator('#printBtn').click()]);
  assert.equal(request.headers().authorization, undefined);
  assert.equal(request.headers()['x-workspace-case'], undefined);
  assert.ok(!request.url().includes(token));
  assert.equal(new URL(request.url()).searchParams.get('case_id'), String(id));
  assert.ok(new URL(request.url()).searchParams.get('sig'));
  await mac.getByText('Новая заметка для печати', { exact: true }).waitFor();
});

test('Mac profile setup, dated reminders and a single rework request use the shared checklist services', { timeout: 60000 }, async t => {
  const id = await seed(false), token = await pair(), mac = await desktop(t, id, token);
  await mac.locator('#setup-region').selectOption('МО');
  await mac.locator('#setup-kind').selectOption('Магазин');
  await mac.locator('#setup-service').selectOption('Переоформление');
  await mac.locator('#setup-submit').click();
  await mac.locator('#lawyer-note').waitFor();
  assert.equal((await stored(id)).checklist_key, 'MO_MAG_RE');
  assert.equal(await mac.locator('#lawyer-note').inputValue(), 'Черновик юриста');
  await mac.getByPlaceholder('О чём напомнить').fill('Тестовый документ');
  await mac.getByLabel('Напомнить', { exact: true }).fill('2090-02-01');
  await mac.locator('.remdates').getByLabel('Выполнить до', { exact: true }).fill('2090-02-02');
  await button(mac, '+ Напомнить').click();
  const row = mac.locator('.remrow');
  await row.getByText('Изменить срок', { exact: true }).click();
  await row.getByLabel('Выполнить до', { exact: true }).fill('2090-02-03');
  await button(row, 'Сохранить срок').click();
  await row.getByText('Выполнить до 03.02.2090', { exact: true }).waitFor();
  const task = (await snapshot(token)).tasks.find(r => r.clientID === String(id));
  assert.equal(task.remindOn, '2090-02-01');
  assert.equal(task.deadline, '2090-02-03');
  await row.locator('.remx').click();
  await row.waitFor({ state: 'detached' });
  assert.ok((await snapshot(token)).tasks.find(r => r.id === task.id).completed);

  const panel = mac.locator('#rework-panel'), before = service.messages.length;
  await button(panel, 'Вернуть на доработку').click();
  await panel.getByLabel('Что нужно доработать').fill('Проверьте адрес');
  await button(panel, 'Отправить менеджеру').click();
  await panel.getByText('На доработке у менеджера', { exact: true }).waitFor();
  await mac.reload();
  await panel.getByText('На доработке у менеджера', { exact: true }).waitFor();
  assert.equal(service.messages.length, before + 1);
  assert.equal(String(service.messages.at(-1).args[0]), '2001');
  assert.match(service.messages.at(-1).args[1], /Проверьте адрес/);
});

test('Mac can archive an unconfigured case and closes it without trying to reopen the archived checklist', { timeout: 60000 }, async t => {
  const id = await seed(false), token = await pair(), mac = await desktop(t, id, token);
  await mac.evaluate(() => { window.lrsReload = archived => { window.archived = archived; }; });
  await mac.locator('#case-archive').click();
  await mac.locator('#case-action-confirm').click();
  await mac.waitForFunction(() => window.archived !== undefined);
  assert.equal(await mac.evaluate(() => window.archived), true);
  assert.equal((await stored(id)).data._stage, 'Архив');
  assert.equal((await snapshot(token)).clients.some(c => c.id === String(id)), false);
  const archived = await fetch(service.origin + '/checklist/view?case_id=' + id, { method: 'POST', headers: headers(token, id) });
  assert.equal(archived.status, 404);
});

test('Mac retries an interrupted reminders load without closing the checklist', async t => {
  const id = await seed(), page = await desktop(t, id, await pair(), true);
  const retry = page.locator('#g-rem button').filter({ hasText: 'Загрузить ещё раз' });
  await retry.waitFor({state: 'attached'});
  await retry.evaluate(b => b.click());
  await page.waitForFunction(() => {
    const group = document.querySelector('#g-rem');
    return group && !/Загружаю|Не удалось обновить/.test(group.textContent) && group.querySelector('input');
  });
  assert.equal((await stored(id)).data._comment, 'Черновик юриста');
});

test('Telegram can restore a case archived on Mac without losing a reminder draft or resaving the checklist', { timeout: 60000 }, async t => {
  const id = await seed(), mac = await desktop(t, id, await pair()), tg = await telegram(t, id);
  const draft = tg.getByPlaceholder('О чём напомнить');
  await draft.fill('Черновик до архивирования');
  await draft.blur();
  let writes = 0, reloads = 0;
  tg.on('request', request => {
    if (request.url().endsWith('/api/checklist/save')) writes++;
    if (request.isNavigationRequest()) reloads++;
  });
  await mac.evaluate(() => { window.lrsReload = archived => { window.archived = archived; }; });
  await mac.locator('#lawyer-note').fill('Изменено на Mac');
  await button(mac.locator('#g-stage'), 'Архив').click();
  await button(mac.locator('#archive-prompt'), 'Убрать в архив').click();
  await mac.waitForFunction(() => window.archived === true);
  const archived = await stored(id);
  assert.equal(archived.data._stage, 'Архив');
  // A second tab can replace the backup while this draft is still open.
  const draftKey = 'zamery_reminder_' + id + '_' + LAWYER;
  const backup = await tg.evaluate(key => {
    const saved = localStorage.getItem(key);
    localStorage.removeItem(key);
    return saved;
  }, draftKey);
  assert.ok(backup);
  assert.equal((await sync(tg)).data._stage, 'Архив');
  assert.equal(await draft.inputValue(), 'Черновик до архивирования');
  assert.equal(reloads, 0);
  await tg.evaluate(([key, value]) => localStorage.setItem(key, value), [draftKey, backup]);
  await Promise.all([tg.waitForResponse(isSync), tg.evaluate(() => window.dispatchEvent(new Event('focus')))]);
  await tg.locator('#case-restore').waitFor();
  assert.equal(await tg.locator('#lawyer-note').isEditable(), false);
  assert.equal(await tg.locator('#lawyer-note').inputValue(), 'Изменено на Mac');
  assert.equal(reloads, 1);
  await tg.locator('#case-restore').click();
  await tg.locator('#case-action-confirm').click();
  await draft.waitFor();
  assert.equal(await draft.inputValue(), 'Черновик до архивирования');
  const restored = await stored(id);
  assert.equal(restored.data._stage, 'Сбор документов');
  assert.equal(restored.data._comment, 'Изменено на Mac');
  assert.deepEqual(restored.data._handoff, archived.data._handoff);
  assert.equal(restored.checklist_revision, archived.checklist_revision + 1);
  assert.equal(writes, 0);
});

test('an unsaved deadline survives a checklist redraw without silently replacing a concurrent edit', { timeout: 60000 }, async t => {
  const id = await seed();
  await service.pool.query("INSERT INTO case_reminders(case_id,text,remind_on,deadline,created_by) VALUES($1,'Synthetic task','2090-02-01','2090-02-02',$2)", [id, LAWYER]);
  const tg = await telegram(t, id), row = tg.locator('.remrow');
  await row.getByText('Изменить срок', { exact: true }).click();
  const field = row.getByLabel('Выполнить до', { exact: true });
  await field.fill('2090-02-20');
  await button(tg.locator('#g-passport'), 'Собственность').click();
  assert.equal(await field.inputValue(), '2090-02-20');
  assert.equal(await field.isVisible(), true);
  await row.getByText('Выполнить до 02.02.2090', { exact: true }).waitFor();
  await service.pool.query("UPDATE case_reminders SET deadline='2090-02-09' WHERE case_id=$1", [id]);
  const [response] = await Promise.all([
    tg.waitForResponse(r => r.url().endsWith('/api/checklist/reminders') && r.request().method() === 'POST'),
    button(row, 'Сохранить срок').click(),
  ]);
  assert.equal(response.request().postDataJSON().expectedDeadline, '2090-02-02');
  assert.equal(response.status(), 409);
  await row.getByText('Выполнить до 09.02.2090', { exact: true }).waitFor();
  assert.equal(await field.inputValue(), '2090-02-09');
});

test('Mac uses the existing authenticated checklist transport to share a saved note and revoke access', { timeout:30000 },async t => {
  const id = await seed(), token = await pair(), mac = await desktop(t,id,token);
  const start = service.messages.length;
  await mac.locator('#g-rem .remadd').waitFor({state:'attached'});
  await mac.locator('#lawyer-note').fill('Актуальный текст с Mac');
  await button(mac,'Поделиться').click();
  await mac.getByRole('button',{name:/Manager A/}).click();
  await button(mac,'Отправить в Telegram').click();
  await mac.getByText(/Бот отправил кнопку в Telegram/).waitFor();
  assert.equal((await stored(id)).data._comment,'Актуальный текст с Mac');
  assert.equal(service.messages.length,start+1);
  assert.equal(String(service.messages[start].args[0]), '2001');
  await button(mac,'Закрыть').click();
  await button(mac,'Поделиться').click();
  await mac.getByRole('button',{name:/Manager A.*Есть доступ/}).click();
  await button(mac,'Отозвать доступ').click();
  await mac.getByText(/Доступ отозван/).waitFor();
  assert.equal((await service.pool.query('SELECT recipient FROM checklist_shares WHERE case_id=$1',[id])).rows.length,0);
});

test('a deadline draft survives unrelated reminder list updates but never adopts a new baseline', {timeout:30000}, async t => {
  const id = await seed(), token = await pair();
  await service.pool.query("INSERT INTO case_reminders(case_id,text,remind_on,deadline,created_by) VALUES($1,'First','2090-02-01','2090-02-02',$2)", [id, LAWYER]);
  const page = await desktop(t,id,token);
  const row = page.locator('.remrow').first();
  const toggle = row.getByText('Изменить срок', { exact:true });
  const field = row.getByLabel('Выполнить до', { exact:true });
  await toggle.click();
  await field.fill('2090-02-20');
  await toggle.click();
  await service.pool.query("INSERT INTO case_reminders(case_id,text,remind_on,created_by) VALUES($1,'Second','2090-03-01',$2)", [id,LAWYER]);
  assert.equal((await sync(page)).remindersChanged,true);
  await page.locator('.remrow').nth(1).getByText('Second').waitFor();
  assert.equal(await field.inputValue(),'2090-02-20');
  await service.pool.query("UPDATE case_reminders SET deadline='2090-02-09' WHERE case_id=$1 AND text='First'", [id]);
  assert.equal((await sync(page)).remindersChanged,true);
  await row.getByText('Выполнить до 09.02.2090',{exact:true}).waitFor();
  assert.equal(await field.inputValue(),'2090-02-09');
});

test('a deadline draft survives an unconfirmed save when the stored deadline is unchanged', {timeout:30000}, async t => {
  const id = await seed(), token = await pair();
  await service.pool.query("INSERT INTO case_reminders(case_id,text,remind_on,deadline,created_by) VALUES($1,'First','2090-02-01','2090-02-02',$2)", [id, LAWYER]);
  const page = await desktop(t,id,token);
  const row = page.locator('.remrow');
  const field = row.getByLabel('Выполнить до', { exact:true });
  await row.getByText('Изменить срок', { exact:true }).click();
  await field.fill('2090-02-20');
  await page.route(service.origin+'/api/checklist/reminders',route=>route.fulfill({status:503,json:{ok:false}}),{times:1});
  const [response] = await Promise.all([
    page.waitForResponse(service.origin+'/api/checklist/reminders?case_id='+id),
    button(row,'Сохранить срок').click()
  ]);
  await response.finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
  assert.equal(await field.inputValue(),'2090-02-20');
  assert.equal(await field.isVisible(),true);
  await button(row,'Сохранить срок').click();
  await row.getByText('Выполнить до 20.02.2090', { exact:true }).waitFor();
});
