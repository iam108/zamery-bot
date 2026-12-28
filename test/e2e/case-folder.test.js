'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { createService, LAWYER, AUDITOR, multiPagePdf } = require('./helpers');

const manager = 2001, colleague = 3011;
let browser, service;

before(async () => {
  service = await createService({ master: true, privateChats: [manager, colleague, AUDITOR] });
  await service.pool.query("INSERT INTO staff(tg_id,name,role,approved) VALUES(3011,'Анна Островская','lawyer',true)");
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await service?.close();
  assert.equal(service.egrnRequests.length, 0);
});

function signedLaunch(id) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now()/1000)), user: JSON.stringify({id}) });
  const secret = createHmac('sha256', 'WebAppData').update('synthetic-e2e-token').digest();
  const text = Array.from(params, ([k,v]) => k + '=' + v).join('\n');
  params.set('hash', createHmac('sha256', secret).update(text).digest('hex'));
  return '#tgWebAppData=' + encodeURIComponent(params.toString());
}

async function launch(t, user, path, status = 200) {
  const viewport = user === LAWYER ? { width:1280, height:880 } : { width:340, height:700 };
  const context = await browser.newContext({ viewport }), errors = [];
  const page = await context.newPage();
  t.after(async () => { await context.close(); assert.deepEqual(errors, []); });
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', dialog => dialog.accept());
  await context.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith(service.origin + '/') || /^(blob:|data:)/.test(url)) return route.continue();
    if (url.startsWith('https://telegram.org/js/')) return route.fulfill({ contentType:'application/javascript', body:'' });
    errors.push(url); return route.abort();
  });
  const [view] = await Promise.all([
    page.waitForResponse(r => r.url().startsWith(service.origin + '/checklist/view?')),
    page.goto(service.origin + path + signedLaunch(user)),
  ]);
  assert.equal(view.status(), status);
  if (status === 403) {
    await page.locator('#checklist-boot-retry').waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /Северная линия|Внутреннее|Аренда\.txt/);
  }
  return page;
}

function invitation(to, caseId) {
  const messages = service.messages.filter(m => m.method === 'sendMessage' && Number(m.args[0]) === to);
  const message = messages.find(m => m.args[2]?.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app?.url);
  assert.ok(message, 'A private button was sent to the selected recipient');
  const url = new URL(message.args[2].reply_markup.inline_keyboard[0][0].web_app.url);
  assert.equal(url.origin, 'https://example.invalid');
  assert.equal(url.pathname, '/checklist');
  assert.equal(url.searchParams.get('case_id'), String(caseId));
  assert.deepEqual([...url.searchParams.keys()].sort(), ['case_id','folder']);
  assert.doesNotMatch(JSON.stringify(message.args), /Внутреннее|Аренда\.txt/);
  return url.pathname + url.search;
}

const responseFor = (page, action) => page.waitForResponse(r =>
  r.url() === service.origin + '/api/checklist/request' && r.request().postDataJSON()?.action === action);

async function confirmed(page, action, click) {
  const [res] = await Promise.all([responseFor(page, action), click()]);
  const data = await res.json();
  assert.equal(res.status(), 200, action + ': ' + (data.error || res.status()));
  assert.equal(data.ok, true);
  await page.locator('#folderPanel[data-mode]:not([aria-busy="true"]) #folderRefresh:enabled').waitFor();
  return data;
}

function refresh(page) {
  return confirmed(page, 'folder_list', () => page.locator('#folderRefresh').click());
}

async function fits(page) {
  assert.equal(await page.locator('#folderPanel').evaluate(el =>
    el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1 &&
    el.getBoundingClientRect().left >= -1), true, 'Folder must fit the viewport without horizontal scrolling');
}

async function openFolder(t) {
  const { rows:[{id}] } = await service.pool.query(`INSERT INTO cases
    (lawyer_tg_id,lawyer_name,org,address,region,kind,service,checklist_key,data)
    VALUES($1,'Никита','ООО «Северная линия»','Москва, Тестовая улица, д. 4','МСК','Общепит','Получение','MSK_OBSH',$2) RETURNING id`,
    [LAWYER, JSON.stringify({ _comment:'Внутреннее обсуждение', docs:{m:{}} })]);
  const owner = await launch(t, LAWYER, '/checklist?case_id=' + id);
  const own = owner.locator('#folderPanel');
  const initial = await confirmed(owner, 'folder_list', () => owner.locator('#folderBtn').click());
  assert.equal(initial.mode, 'owner');
  assert.equal(initial.files.length, 0);
  return { owner, own, id, initial };
}

test('A live case folder follows only approved files across devices, manager tasks and revocation', { timeout: 60000 }, async t => {
  const { owner, own, id, initial } = await openFolder(t);
  const certificate = initial.slots.find(s => s.label.startsWith('Справка'));
  assert.ok(certificate, 'The template supplies the document slot');
  await fits(owner);

  const local = await mkdtemp(join(tmpdir(), 'lrs-e2e-'));
  t.after(() => rm(local, { recursive:true, force:true }));
  await mkdir(join(local, 'Право'));
  await writeFile(join(local, 'Право', 'Аренда.txt'), 'Синтетический договор');
  await writeFile(join(local, '.служебное.txt'), 'Не загружать');

  await own.locator('#folderDirectory').setInputFiles(local);
  await own.getByText('Аренда.txt', {exact:false}).first().waitFor();
  assert.equal((await service.pool.query('SELECT id FROM case_folder_files WHERE case_id=$1',[id])).rows.length, 0,
    'Selection alone must not publish files');
  await confirmed(owner, 'folder_upload', () => own.locator('#folderUpload').click());
  await own.locator('#folderShareOpen').click();
  await own.locator('#folderRecipient').selectOption(String(colleague));
  await own.locator('#folderLive').check();
  await fits(owner);
  assert.equal(service.messages.filter(m => Number(m.args[0]) === colleague).length, 0);
  const grant = await confirmed(owner, 'folder_share', () => own.locator('#folderShare').click());
  assert.equal(grant.notified, true);
  const path = invitation(colleague, id);
  await launch(t, AUDITOR, path, 403);
  const reader = await launch(t, colleague, path);
  const read = reader.locator('#folderPanel');
  const first = await refresh(reader);
  assert.equal(first.mode, 'reader');
  assert.equal(first.live, true);
  assert.deepEqual(first.files.map(f => f.name), ['Аренда.txt']);
  assert.match(first.files[0].path, /(?:^|\/)Право$/);
  await read.locator('[data-slot="' + first.files[0].slot + '"]').click();
  await read.getByText('Аренда.txt', {exact:false}).first().waitFor();
  assert.doesNotMatch(await read.innerText(), /Внутреннее|служебное|Manager A/);
  assert.equal(await reader.locator('#list, #shareBtn, #folderBtn, #folderFiles, #folderDirectory, #folderShareOpen, #folderAssignOpen').count(), 0);
  await fits(reader);

  await own.locator('#folderBack').click();
  await own.locator('[data-slot="' + certificate.key + '"]').click();
  await own.locator('#folderAssignOpen').click();
  await own.locator('#folderManager').selectOption(String(manager));
  await own.locator('#folderTitle').fill('Заказать справку');
  const due = new Date(Date.now() + 7 * 86400000).toISOString().slice(0,10);
  await own.locator('#folderDue').fill(due);
  const task = await confirmed(owner, 'folder_assign', () => own.locator('#folderAssign').click());
  assert.equal(task.notified, true);
  const taskPath = invitation(manager, id);
  await launch(t, colleague, taskPath, 403);
  const assignee = await launch(t, manager, taskPath);
  const work = assignee.locator('#folderPanel');
  await work.getByText('Заказать справку', {exact:false}).first().waitFor();
  await fits(assignee);
  const assigned = await refresh(assignee);
  assert.equal(assigned.mode, 'task');
  assert.deepEqual(assigned.slots.map(s => s.key), [certificate.key]);
  assert.deepEqual(assigned.files, []);
  assert.equal(assigned.tasks[0].due, due);
  assert.doesNotMatch(await work.innerText(), /Внутреннее|Аренда\.txt|Островская/);
  await confirmed(assignee, 'folder_ordered', () => work.locator('#folderOrdered').click());
  const pdf = multiPagePdf();
  await work.locator('#folderFiles').setInputFiles({
    name:'Справка.pdf', mimeType:'application/pdf', buffer:pdf,
  });
  await confirmed(assignee, 'folder_upload', () => work.locator('#folderUpload').click());
  const pending = await refresh(owner);
  assert.equal(pending.tasks.find(item => item.id === task.id).state, 'review');
  assert.deepEqual((await refresh(reader)).files.map(f => f.name), ['Аренда.txt']);
  await own.locator('[data-slot="' + certificate.key + '"]').click();
  await confirmed(owner, 'folder_review', () => own.locator('#folderAccept').click());
  const updated = await refresh(reader);
  assert.deepEqual(updated.files.map(f => f.name).sort(), ['Аренда.txt', 'Справка.pdf']);
  await read.locator('[data-slot="' + certificate.key + '"]').click();
  await read.getByText('Справка.pdf', {exact:false}).first().waitFor();
  await fits(reader);

  await confirmed(owner, 'folder_send', () => own.locator('#folderZip').click());
  const download = service.messages.find(m => m.method === 'sendDocument');
  assert.equal(Number(download.args[0]), LAWYER);
  assert.match(download.item.filename, /\.zip$/);
  assert.ok(download.item.bytes.includes(pdf));
  assert.ok(download.item.bytes.includes(Buffer.from('Синтетический договор')));
  assert.ok(!download.item.bytes.includes(Buffer.from('Не загружать')));

  await own.locator('#folderShareOpen').click();
  await confirmed(owner, 'folder_revoke', () => own.locator('[data-revoke="' + grant.id + '"]').click());
  const [denied] = await Promise.all([responseFor(reader, 'folder_list'), read.locator('#folderRefresh').click()]);
  assert.equal(denied.status(), 403);
  await read.getByText('Справка.pdf', {exact:false}).first().waitFor({state:'hidden'});
  assert.doesNotMatch(await reader.locator('body').innerText(), /Северная линия|Аренда\.txt|Справка\.pdf/);
  await launch(t, colleague, path, 403);
});

test('A selected snapshot shares only the approved file version despite later edits', { timeout:40000 }, async t => {
  const { owner, own, id } = await openFolder(t);
  const localFile = (name, text) => ({ name, mimeType:'text/plain', buffer:Buffer.from(text) });
  const a = localFile('Заявление.txt', 'Первый вариант'), b = localFile('Не отправлять.txt', 'Внутреннее');
  await own.locator('#folderFiles').setInputFiles([a,b]);
  await own.locator('#folderUpload').click();
  await own.locator('[data-send]').nth(1).waitFor();
  const original = await refresh(owner);
  assert.equal(original.files.length, 2);
  const allowed = original.files.find(f => f.name === a.name);
  const excluded = original.files.find(f => f.name === b.name);
  await own.locator('#folderShareOpen').click();
  await own.locator('#folderRecipient').selectOption(String(AUDITOR));
  await own.locator('#folderSnapshot').check();
  await own.locator('[data-file-select="' + allowed.id + '"]').check();
  await own.locator('[data-file-select="' + excluded.id + '"]').uncheck();
  const grant = await confirmed(owner, 'folder_share', () => own.locator('#folderShare').click());
  assert.equal(grant.notified, true);
  const path = invitation(AUDITOR, id);
  const reader = await launch(t, AUDITOR, path);
  const before = await refresh(reader);
  assert.equal(before.live, false);
  assert.deepEqual(before.files.map(f => f.id), [allowed.id]);
  assert.doesNotMatch(await reader.locator('body').innerText(), /Не отправлять|Внутреннее/);

  await own.locator('#folderBack').click();
  await own.locator('#folderFiles').setInputFiles(localFile(a.name, 'Второй вариант'));
  const replacement = await confirmed(owner, 'folder_upload', () => own.locator('#folderUpload').click());
  assert.notEqual(replacement.id, allowed.id);
  const after = await refresh(reader);
  assert.deepEqual(after.files.map(f => f.id), [allowed.id]);
  assert.equal(after.files[0].version, 1);
});

test('A folder uploaded via the picker and then dropped keeps one document and its relative path', async t => {
  const {owner,own}=await openFolder(t);
  const local=await mkdtemp(join(tmpdir(),'lrs-folder-'));
  t.after(()=>rm(local,{recursive:true,force:true}));
  await mkdir(join(local,'Право'));
  const document=join(local,'Право','Аренда.txt');
  await writeFile(document,'Первая версия');
  await own.locator('#folderDirectory').setInputFiles(local);
  const original=await confirmed(owner,'folder_upload',()=>own.locator('#folderUpload').click());
  const session=await owner.context().newCDPSession(owner);
  const zone=own.locator('.cf-drop');
  async function dropDirectory() {
    const rect=await zone.boundingBox();
    const x=rect.x+8,y=rect.y+8;
    const data={items:[], files:[local], dragOperationsMask:1};
    for (const type of ['dragEnter','dragOver','drop'])
      await session.send('Input.dispatchDragEvent',{type,x,y,data});
    return confirmed(owner,'folder_upload',()=>own.locator('#folderUpload').click());
  }
  const repeat=await dropDirectory();
  const {files}=await refresh(owner);
  assert.deepEqual(files.map(f=>[f.path,f.name]),[['Право','Аренда.txt']]);
  assert.equal(repeat.id,original.id);
  assert.equal(repeat.duplicate,true);
  await writeFile(document,'Вторая версия');
  await dropDirectory();
  assert.deepEqual((await refresh(owner)).files.map(f=>[f.path,f.version,f.state]),
    [['Право',2,'accepted'],['Право',1,'superseded']]);
});

test('Refreshing a case folder during a slow drop keeps the file pending only in the original panel', async t => {
  const {owner,own}=await openFolder(t);
  async function beginDrop() {
    await own.locator('.cf-drop').evaluate(zone => {
      const entry={isFile:true,file(done) {
        window.completeDrop=()=>done(new File(['Тест'],'Новый.txt',{type:'text/plain'}));
      }};
      zone.ondrop({preventDefault(){},dataTransfer:{items:[{webkitGetAsEntry:()=>entry}]}});
    });
  }
  await beginDrop();
  await refresh(owner);
  await owner.evaluate(()=>window.completeDrop());
  assert.equal(await own.locator('#folderUpload').count(),1);
  assert.equal(await own.getByText('Новый.txt').count(),1);
  await own.locator('#folderClear').click();
  await beginDrop();
  await own.locator('#folderClose').click();
  await own.waitFor({state:'hidden'});
  const data=await confirmed(owner,'folder_list',()=>owner.locator('#folderBtn').click());
  await owner.evaluate(()=>window.completeDrop());
  assert.equal(await own.locator('#folderUpload').count(),0);
  assert.deepEqual(data.files,[]);
});
