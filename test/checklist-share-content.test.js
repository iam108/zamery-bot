'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const content = require('../src/web/checklist-share-content');
const { LISTS } = require('../src/checklists');

const list = LISTS.MSK_OBSH;
const field = label => list.sections.flatMap(s => s.i).find(i => i.l === label).id;
const client = { org:'Объект А', address:'Улица 1', lawyer_name:'Юрист А', region:'МСК', service:'Получение', kind:'Общепит' };

test('shared checklist presents the saved answers, document marks, long notes and deadlines as text only', () => {
  const comment = 'Первая строка\n' + 'Очень длинная строка. '.repeat(700) + 'Последняя строка';
  const data = {
    _stage:'Подано', _submittedOn:'2026-12-11', _decisionDue:'2027-01-12', _comment:comment,
    basis:'Аренда', fl_arrest:{ s:'yes', c:'Ограничение\nпо записи', by:'Первый автор', at:'18.12.2026' },
    [field('Акт приёма-передачи')]:{ s:'bad', c:'Нет квартиры в акте' },
    [field('Площадь соответствует')]:{ s:'na' },
    [field('Этаж соответствует')]:{ s:'ok', c:'Замечание снято' },
    [field('На здание / помещение №')]:'Зал <дом> & этаж',
    obosobka:'Требуется', [field('Комментарий по обособке')]:'Отделение 123',
    docs:{ m:{ 'Выписка из ЕГРН':'ok', 'Платёжка госпошлины':'bad' }, by:'Второй автор',
      at:'21.12.2026', other:'Схема зала', reqAt:'19.12.2026' }
  };
  const reminders = [{ text:'Проверить бумаги', date:'2026-12-24', deadline:'2026-12-26', by:'Третий автор' }];
  const html = content({ ...client, data }, list, { done:8, total:43 }, reminders);
  for (const fragment of ['Объект А', 'Улица 1', 'Юрист А', 'Заполнено 8 из 43', 'Подано 11.12.2026', 'Решение до 12.01.2027',
    'Аренда', 'Ограничение\nпо записи', 'Первый автор · 18.12.2026', 'Нет квартиры в акте', 'Проблема', 'Н/П', 'Ок',
    'Прежний комментарий', 'Замечание снято', 'Зал &lt;дом&gt; &amp; этаж', 'Отделение 123', 'Второй автор · 21.12.2026',
    'Схема зала', '19.12.2026', 'Проверить бумаги', 'Напоминание на 24.12.2026', 'Выполнить до 26.12.2026', 'Третий автор']) {
    assert.ok(html.includes(fragment), fragment);
  }
  assert.ok(html.includes(comment) && html.indexOf(comment) < html.indexOf('Паспорт объекта'));
  assert.match(html, /Выписка из ЕГРН<\/span><strong[^>]*>Есть/);
  assert.match(html, /Платёжка госпошлины<\/span><strong[^>]*>Нет/);
  assert.match(html, /Папка подача<\/span><small>0\/1/);
  assert.match(html, /Не заполнено/);
  assert.doesNotMatch(html, /<(?:script|button|input|textarea|style|a)\b/i);
});

test('hidden saved answers are separated from current progress and empty conditional rows are omitted', () => {
  const data = { basis:'Собственность', graph_dog:'Нет', obosobka:'Не требуется',
    [field('Акт приёма-передачи')]:{ s:'bad', c:'Старый комментарий' },
    [field('Комментарий по обособке')]:'Прежняя обособка',
    [field('Юр. адрес совпадает с РАР')]:{ s:'ok' } };
  const html = content({ ...client, data }, list, { done:2, total:39 });
  const [active, old] = html.split('<details data-section="previous">');
  assert.match(active, /Заполнено 2 из 39/);
  assert.match(active, /Паспорт объекта<\/span><small>1\/3/);
  assert.match(active, /Право собственности подтверждено/);
  for (const fragment of ['Графика в договоре', 'Старый комментарий', 'Прежняя обособка', 'Юр. адрес совпадает с РАР']) {
    assert.ok(!active.includes(fragment) && old.includes(fragment), fragment);
  }
  assert.match(old, /Прежние ответы/);
  assert.doesNotMatch(html, /Срок аренды совпадает/);
  assert.doesNotMatch(content({ ...client, data:{basis:'Собственность'} }, list, {done:1,total:39}), /Прежние ответы/);
});

test('shared view escapes untrusted text and excludes unrelated case fields, internal data and unlisted document names', () => {
  const attack = '</div><script>alert(1)</script>', hidden = 'not-for-sharing';
  const data = { _comment:attack, _handoff:hidden, _lastClientAction:hidden, _workspaceNote:hidden, retiredAnswer:hidden,
    fl_arrest:{ s:'yes', c:attack, by:attack, delivery:hidden }, docs:{ m:{ [hidden]:'ok' }, other:attack, reqAt:attack } };
  const html = content({ ...client, org:attack, client:hidden, phone:hidden, inn:hidden, contacts:[hidden], comment:hidden,
    audit_text:hidden, stage_history:[hidden], data }, list, {done:1,total:43}, [{text:attack, by:attack, delivery:hidden}]);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /not-for-sharing|<script|_workspaceNote|_handoff|_lastClientAction/);
});

test('each template exposes stable, unique sections for refresh and retains the document request date after completion', () => {
  for (const template of Object.values(LISTS)) {
    const docs = template.sections.flatMap(s => s.i).find(i => i.t === 'docs');
    const data = { docs:{ m:Object.fromEntries(docs.o.map(name => [name,'ok'])), reqAt:'17.12.2026' } };
    const html = content({ ...client, data }, template, {done:1,total:43}, [{text:'Срок'}]);
    const sections = [...html.matchAll(/data-section="([^"]+)"/g)].map(m => m[1]);
    assert.ok(sections.includes('passport') && sections.includes('reminders'));
    assert.equal(new Set(sections).size, sections.length);
    assert.match(html, /17\.12\.2026/);
    assert.match(html, /Папка подача<\/span><small>1\/1/);
  }
});
