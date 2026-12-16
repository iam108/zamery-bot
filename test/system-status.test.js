'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMonitor, databaseHealth } = require('../src/service-monitor');
const { showStatus, deliveryLine, formatStatus } = require('../src/bot/system-status');

const at = Date.parse('2026-12-16T08:30:00Z');
const env = { ADMIN_TG_IDS: '1, 42;56', EGRN_TOKEN: 'synthetic', EGRN_DECLARANT_ID: 'test' };
function chat(id = 42, type = 'private') {
  const replies = [];
  return { chat: { id, type }, from: { id }, replies, reply: (text, opts) => replies.push({ text,opts }) };
}

test('health endpoint checks the database, rejects non-DB success and does not expose errors', async () => {
  for (const [result, expected] of [[{ rows: [{ ready: 1 }] },200], ['Checking your browser',503], [new Error('secret'),503]]) {
    const probe = databaseHealth({ query: async () => { if (result instanceof Error) throw result; return result; } });
    const output = { set(_, value) { assert.equal(value, 'no-store'); return this; }, status(value) { this.code = value; return this; }, json(value) { this.body = value; } };
    await probe({}, output);
    assert.equal(output.code, expected);
    assert.equal(output.body.ok, expected === 200);
    assert.deepEqual(Object.keys(output.body), ['ok', 'ts']);
  }
});

test('a hung database is bounded and concurrent health checks share just one query', async () => {
  let hits = 0, release;
  const probe = databaseHealth({ query: () => { hits++; return new Promise(resolve => { release = resolve; }); } }, 20);
  const output = { set(){return this;},status(value){assert.equal(value,503);return this;},json({ok}){assert.equal(ok,false);} };
  await Promise.all([probe({},output),probe({},output)]);
  assert.equal(hits,1);release({rows:[]});
});

test('admin private button and command do not disclose state after role revocation or in groups', async () => {
  let checks = 0;
  const pool = { query: async sql => {
    if (sql.startsWith('SELECT 1 FROM staff')) return { rows: ++checks === 1 ? [{}] : [] };
    return { rows: [] };
  } };
  for (const user of [chat(42,'supergroup'),chat(43),{...chat(),chat:{type:'private',id:53}}]) {
    await showStatus(user,{pool,env});assert.equal(user.replies.length,0);
  }
  assert.equal(checks,0);
  const revoked=chat();
  await showStatus(revoked,{pool,env});
  assert.equal(revoked.replies.length,0); assert.equal(checks,2);
  await showStatus(revoked,{pool,env});assert.equal(revoked.replies.length,0);
});

test('a database or queue outage never becomes a clean summary or exposes secrets', async () => {
  for(const outage of ['auth','queues']) {
    const ctx = chat(), pool = {query: async sql => {
      if(outage==='queues' && sql.startsWith('SELECT 1 FROM staff'))return {rows:[{}]};
      throw new Error('test-db-login-secret');
    }};
    await showStatus(ctx,{pool,env});
    assert.equal(ctx.replies.length,1);
    assert.doesNotMatch(ctx.replies[0].text,/secret|Готовы без полной доставки · 0/);
    assert.match(ctx.replies[0].text,/не удалось/i);
  }
});

test('last successful cycles reflect errors, stalled sweeps, restarts and only the requesting Mac account', () => {
  let ms = at;
  const monitor = createMonitor(()=>ms);
  monitor.workspace('1234');
  assert.equal(monitor.snapshot(42).mac,undefined);
  monitor.workspace(42); const finish = monitor.begin('reminders');
  assert.equal(monitor.snapshot('42').reminders.state,'running');
  finish(true);
  monitor.begin('egrn')(false);
  assert.equal(monitor.snapshot(42).egrn.state,'error');
  const stale = monitor.begin('egrn'); monitor.begin('egrn')(true); stale(false);
  assert.equal(monitor.snapshot(42).egrn.state,'ok');
  ms += 8*60000;
  assert.equal(monitor.snapshot(42).egrn.state,'late');
  assert.equal(monitor.snapshot(42).reminders.state,'ok');
  monitor.begin('reminders')(false);
  assert.equal(monitor.snapshot(42).reminders.success,at);
  const text = formatStatus({ now: ms, runtime:monitor.snapshot(42), enabled:true });
  assert.match(text,/ошибка · последний успех 16.12 11:30/);
  assert.match(text,/нет свежего запуска/);assert.match(text,/данные выданы 16.12 11:30/);
  assert.equal(createMonitor().snapshot(42).mac,undefined);
});

test('receipts for group, personal copies, XML originals, multiple large-file replies and missing originals are independent', () => {
  const row = { ordered_by: 11, chat_id: -123, status_msg_id: 3, files_sent:-1, id_statement:777,
    targets:[{ chat:-123,reply:8 },{ chat:12,case_id:43 }], delivery_manifest:['a','b','c','d'],files:[
      { key:'a',chat:-123,id:4,receipts:[{chat:11,id:5},{chat:11,id:5}] },
      { key:'b',kind:'link',chat:-123,id:9,receipts:[{chat:-123,reply:3,id:9},{chat:12,id:7}] },
      { key:'c',chat:-123,id:6,document_kind:'xml' },
    ] };
  assert.match(deliveryLine(row),/группа 2\/4 · юрист 1\/3 · заказчик 1\/3/);
  row.files[1].receipts.push({chat:-123,reply:8,id:10});
  assert.match(deliveryLine(row),/группа 3\/4/);
  assert.match(deliveryLine({...row,delivery_manifest:null}),/Состав комплекта не подтверждён/);
  assert.match(deliveryLine({...row,uncertain:true}),/проверьте чат до повтора/);
});

test('live SQL on synthetic stores excludes archived and complete cases, counts partial channels, bounds the time window and does not emit secrets', {skip:!process.env.PGLITE_TEST_MODULE}, async t=>{
  const {PGlite}=require(process.env.PGLITE_TEST_MODULE), db=new PGlite();
  t.after(()=>db.close());
  await db.exec(`
    CREATE TABLE staff(tg_id bigint,approved boolean);
    INSERT INTO staff VALUES(42,true);
    CREATE TABLE cases(id int,data jsonb,decision_due date,reminded_on date);
    INSERT INTO cases VALUES(1,'{"_stage":"Архив","_handoff":{"version":2,"completed":false}}','2026-12-01',null),
      (2,'{"_stage":"Подано","_handoff":{"version":2,"completed":true,"groupNotice":{"required":true,"status":"pending"}}}','2026-12-15',null),
      (3,'{"_handoff":{"version":2,"completed":false}}',null,null);
    CREATE TABLE case_reminders(case_id int,done bool,sent_at timestamptz,remind_on date);
    INSERT INTO case_reminders VALUES(1,false,null,'2026-12-12'),(2,false,null,'2026-12-15'),(2,true,null,'2026-12-14');
    CREATE TABLE egrn_orders(id serial,id_statement bigint,files_sent int,ordered_by bigint,chat_id bigint,status_msg_id bigint,
      delivery_manifest jsonb,delivery_state jsonb,error text,deliver jsonb,file_msgs jsonb,status text,created_at timestamptz,updated_at timestamptz);
    INSERT INTO egrn_orders VALUES(default,789,-1,88,-1000,9,'["a"]','{}','нет доступа SECRET','[{"chat":101,"case_id":222}]',
      '[{"key":"a","id":9,"chat":-1000,"deliveries":[{"id":10,"chat":88}],"name":"SECRET.txt"}]','done',now(),now()),
      (default,790,-1,88,-1000,9,null,null,null,null,null,'done',now()-interval '31 days',now()),
      (default,791,0,88,-1000,9,null,null,null,null,null,'ordered',now()-interval '80 hours',now());
  `);
  const pool={query(sql,args){assert.match(sql.trim(),/^SELECT/);return db.query(sql,args);}};
  const ctx=chat();
  await showStatus(ctx,{pool,env,now:()=>at});
  const result=ctx.replies[0];assert.equal(result.opts.protect_content,true);
  assert.match(result.text,/1 вручную, 1 по решениям/);
  assert.match(result.text,/юристу 1 \/ в группу 1/);
  assert.match(result.text,/Требуют сверки · 1/);
  assert.match(result.text,/№789 · проверить доступ\nгруппа 1\/1 · юрист 0\/1 · заказчик 1\/1/);
  assert.doesNotMatch(result.text,/790|1000|SECRET|\.txt|222/);
  const before=chat();await showStatus(before,{pool,env,now:()=>at-4*3600000});
  assert.match(before.replies[0].text,/0 по решениям/);
});
