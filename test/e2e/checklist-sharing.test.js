'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { chromium } = require('playwright');
const { createService, openPage, LAWYER } = require('./helpers');

let browser, service;
const reader = 3011;

before(async () => {
  service = await createService({master:true, privateChats:[reader]});
  await service.pool.query(`INSERT INTO staff (tg_id,name,username,role,approved) VALUES
    (3011,'Анна Соколова','sokolova','lawyer',true),
    (3012,'Ольга Орлова','orlova','lawyer',true),
    (3013,'Алёна Иванова','ivanova','lawyer',true)`);
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await service?.close();
  assert.equal(service.egrnRequests.length, 0);
});

async function editor(t) {
  const data = {basis:'Аренда', _comment:'Исходный текст', _handoff:{private:'Synthetic secret'},
    fl_zapret:{s:'yes',c:'Уточнить у собственника'}, docs:{m:{},other:'План помещения'}};
  const { rows:[{id}] } = await service.pool.query(`INSERT INTO cases
    (lawyer_tg_id,lawyer_name,org,address,region,kind,service,checklist_key,data)
    VALUES($1,'Никита','ООО «Маяк»','Москва, ул. Садовая, д. 4','МСК','Общепит','Получение','MSK_OBSH',$2) RETURNING id`,
    [LAWYER, JSON.stringify(data)]);
  const { page, context, blocked, errors } = await openPage(browser,service,LAWYER,{pathname:'/checklist?case_id='+id});
  t.after(async () => {
    await context.close();
    assert.deepEqual(blocked, []); assert.deepEqual(errors, []);
  });
  await page.locator('#g-rem .remadd').waitFor({state:'attached'});
  return {page,id};
}

async function openInvitation(t, url, user) {
  const context = await browser.newContext({viewport:{width:360,height:720}});
  const page = await context.newPage(), errors=[];
  page.setDefaultTimeout(7500);
  page.on('pageerror', e => errors.push(e.message));
  await context.route('**/*', route => {
    const target = new URL(route.request().url());
    if (target.origin === service.origin) return route.continue();
    if (target.origin === 'https://telegram.org') return route.fulfill({ contentType:'application/javascript', body:'' });
    errors.push(target.origin); return route.abort();
  });
  t.after(async () => { await context.close(); assert.deepEqual(errors,[]); });
  const params = new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)), user:JSON.stringify({id:user})});
  const secret = createHmac('sha256','WebAppData').update('synthetic-e2e-token').digest();
  const text = Array.from(params, ([k,v])=> k+'='+v).join('\n');
  params.set('hash', createHmac('sha256',secret).update(text).digest('hex'));
  await page.goto(service.origin + url.pathname + url.search + '#tgWebAppData=' + encodeURIComponent(params.toString()));
  return page;
}

async function choose(page) {
  await page.getByRole('button',{name:'Поделиться', exact:true}).click();
  await page.getByRole('searchbox',{name:'Поиск коллеги'}).fill('@soko');
  assert.equal(await page.locator('#sharePeople .colleague').count(),1);
  await page.getByRole('button',{name:/Анна Соколова/}).click();
}
const send = page => page.getByRole('button',{name:'Отправить в Telegram', exact:true}).click();

test('Sharing from Telegram sends only saved content, refreshes the same open view and revokes it', {timeout:40000}, async t => {
  const {page, id} = await editor(t);
  const start = service.messages.length;
  await page.setViewportSize({width:320,height:680});
  await page.locator('#lawyer-note').fill('Новая заметка\nПроверить <этаж>');
  await choose(page);
  assert.equal(service.messages.length,start);
  assert.equal(await page.locator('#sharePanel').evaluate(el=>el.scrollWidth<=el.clientWidth), true);
  await send(page);
  await page.getByText('Доступ открыт. Бот отправил кнопку в Telegram.',{exact:true}).waitFor();
  assert.equal(service.messages.length,start+1);
  const message = service.messages[start].args;
  assert.equal(String(message[0]), String(reader));
  const url = new URL(message[2].reply_markup.inline_keyboard[0][0].web_app.url);
  const other = await openInvitation(t,url,3012);
  await other.locator('#checklist-boot-retry').waitFor();
  assert.doesNotMatch(await other.locator('body').innerText(),/Маяк|Новая заметка/);
  const colleague = await openInvitation(t,url,reader);
  await colleague.getByText('Только просмотр').waitFor();
  assert.equal(await colleague.locator('main input, main textarea, main button, #printBtn, #shareBtn, #list').count(),0);
  const shown = await colleague.locator('main').textContent();
  for (const expected of ['Новая заметка\nПроверить <этаж>', 'Уточнить у собственника', 'План помещения']) assert.ok(shown.includes(expected));
  assert.ok(!shown.includes('Synthetic secret'));
  await colleague.locator('[data-section="passport"] summary').click();
  await service.pool.query(`UPDATE cases SET data=jsonb_set(data,'{_comment}','"Уточнено на Mac"') WHERE id=$1`,[id]);
  await colleague.getByRole('button',{name:'Обновить'}).click();
  await colleague.getByText('Уточнено на Mac').waitFor();
  assert.equal(await colleague.locator('[data-section="passport"][open]').count(),0);
  await page.getByRole('button',{name:'Отозвать доступ'}).click();
  await page.getByText(/Доступ отозван/).waitFor();
  await colleague.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await colleague.getByText(/Доступ к чек-листу закрыт/).waitFor();
  assert.equal(await colleague.locator('main').textContent(),'');
  assert.equal(service.messages.length,start+1);
});

test('A failed save blocks sharing and retains the unsaved note in the original editor', { timeout:30000 },async t => {
  const {page,id} = await editor(t);
  const start = service.messages.length;
  await page.route('**/api/checklist/save',route => route.fulfill({status:503,json:{ok:false}}));
  await page.locator('#lawyer-note').fill('Не потерять текст');
  await choose(page);
  await send(page);
  await page.getByText(/Сначала сохраните актуальные ответы/).waitFor();
  await page.getByRole('button',{name:'Закрыть',exact:true}).click();
  assert.equal(await page.locator('#lawyer-note').inputValue(),'Не потерять текст');
  assert.equal(service.messages.length,start);
  const { rows } = await service.pool.query('SELECT id FROM cases WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM checklist_shares WHERE case_id=$1)',[id]);
  assert.equal(rows.length,1);
});
