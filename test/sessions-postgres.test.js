const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { promisify } = require('node:util');
const PgSession = require('connect-pg-simple')(require('express-session'));

// Optional isolated PostgreSQL/WASM runtime; never connects to the production database.
test('migration and session persistence, expiry, touch and logout in PostgreSQL',
  { skip: !process.env.PGLITE_TEST_MODULE }, async () => {
    const { PGlite } = require(process.env.PGLITE_TEST_MODULE);
    const db = new PGlite();
    const pool = {
      query: (sql, params) => params ? db.query(sql, params) : db.exec(sql),
      connect: async () => ({ query: pool.query, release() {} }),
      end: async () => {},
    };
    const context = { module: { exports: {} }, console: { log() {}, error() {} }, require(name) {
      if (name === 'dotenv') return { config() {} };
      if (name === './pool') return pool;
      if (name === '../web/order-egrn-links') return { DDL: require('../src/web/order-egrn-links').DDL };
      if (name === '../bot/manual-order-attachments') return { DDL: require('../src/bot/manual-order-attachments').DDL };
      if (name === '../bot/egrn-budget') return { DDL: require('../src/bot/egrn-budget').DDL };
      if (name === '../web/order-materials') return { DDL: require('../src/web/order-materials').DDL };
      if (name === '../web/checklist-sharing') return require('../src/web/checklist-sharing');
      if (name === '../web/workspace') return { SESSION_DDL: require('../src/web/workspace').SESSION_DDL };
      throw new Error('Unexpected require: ' + name);
    } };
    vm.createContext(context);
    const source = fs.readFileSync(path.join(__dirname, '../src/db/migrate.js'), 'utf8');
    vm.runInContext(source.replace(/migrate\(\)\.then\([\s\S]*$/, 'module.exports = migrate;'), context);
    const options = { pool, tableName: 'web_sessions', pruneSessionInterval: false };
    const first = new PgSession(options);
    const second = new PgSession(options);
    const call = (store, method, ...args) => promisify(store[method]).call(store, ...args);
    try {
      await context.module.exports();
      await db.exec(`CREATE TABLE cases(id INT PRIMARY KEY, data JSONB DEFAULT '{}');
        CREATE TABLE case_reminders(id INT PRIMARY KEY,case_id INT,created_by BIGINT);
        CREATE TABLE egrn_orders(id INT PRIMARY KEY);
        CREATE TABLE reports(id INT PRIMARY KEY);
        INSERT INTO cases VALUES(1,'{"answer":"kept"}');
        INSERT INTO case_reminders(id) VALUES(1);
        INSERT INTO egrn_orders VALUES(1);
        INSERT INTO reports VALUES(1);`);
      await context.module.exports(); // Safe to rerun the deployed migration.
      await context.module.exports();
      const upgraded = (await db.query('SELECT data,checklist_revision,decision_reminder_delivery FROM cases WHERE id=1')).rows[0];
      assert.deepEqual(upgraded.data, { answer: 'kept' }); assert.equal(upgraded.checklist_revision, 0);
      assert.deepEqual(upgraded.decision_reminder_delivery, {});
      assert.deepEqual((await db.query('SELECT stage_history FROM cases WHERE id=1')).rows[0].stage_history, []);
      assert.deepEqual((await db.query('SELECT delivery FROM case_reminders WHERE id=1')).rows[0].delivery, {});
      assert.equal((await db.query('SELECT deadline FROM case_reminders WHERE id=1')).rows[0].deadline, null);
      assert.deepEqual((await db.query('SELECT request_id,request_signature FROM case_reminders WHERE id=1')).rows[0],{request_id:null,request_signature:null});
      await db.exec("INSERT INTO case_reminders(id,case_id,created_by,request_id,request_signature) VALUES(2,1,808,'00000000-0000-4000-8000-000000000001','original')");
      await assert.rejects(db.exec("INSERT INTO case_reminders(id,case_id,created_by,request_id,request_signature) VALUES(3,1,808,'00000000-0000-4000-8000-000000000001','duplicate')"),error=>error.code==='23505');
      assert.deepEqual((await db.query('SELECT delivery_revision,request_key,processing_token,processing_until FROM egrn_orders WHERE id=1')).rows[0],
        { delivery_revision: 0, request_key: null, processing_token: null, processing_until: null });
      assert.deepEqual((await db.query('SELECT delivery_state FROM egrn_orders WHERE id=1')).rows[0].delivery_state, {});
      assert.equal((await db.query('SELECT incoming_key FROM reports WHERE id=1')).rows[0].incoming_key, null);
      assert.equal((await db.query('SELECT last_message_at FROM reports WHERE id=1')).rows[0].last_message_at, null);
      await db.exec("INSERT INTO egrn_orders(id,request_key) VALUES(2,'same-intent')");
      await assert.rejects(db.exec("INSERT INTO egrn_orders(id,request_key) VALUES(3,'same-intent')"), error => error.code === '23505');
      // Existing links must be protected before anyone opens the sharing UI.
      await db.exec(`ALTER TABLE cases ADD COLUMN lawyer_tg_id BIGINT, ADD COLUMN checklist_key TEXT;
        CREATE TABLE staff(tg_id BIGINT PRIMARY KEY, approved BOOLEAN, role TEXT);
        INSERT INTO staff VALUES (11,true,'lawyer'),(12,true,'lawyer');
        CREATE TABLE checklist_shares(case_id INT, sender BIGINT, recipient BIGINT);
        INSERT INTO checklist_shares VALUES (1,11,12);`);
      await context.module.exports();
      await context.module.exports();
      assert.equal((await db.query('SELECT * FROM checklist_shares')).rows.length, 1);
      await db.exec("UPDATE staff SET approved=false WHERE tg_id=12; UPDATE staff SET approved=true WHERE tg_id=12");
      assert.equal((await db.query('SELECT * FROM checklist_shares')).rows.length, 0);
      const expires = new Date(Date.now() + 86400000);
      await call(first, 'set', 'restart-check', { auth: true, cookie: { expires } });
      await first.close();
      assert.equal((await call(second, 'get', 'restart-check')).auth, true);
      await call(second, 'touch', 'restart-check', { cookie: { expires: new Date(Date.now() + 172800000) } });
      const expiry = await db.query('SELECT expire FROM web_sessions WHERE sid=$1', ['restart-check']);
      assert.ok(new Date(expiry.rows[0].expire) > expires);
      await call(second, 'set', 'expired-check', { auth: true, cookie: { expires: new Date(Date.now() - 60000) } });
      assert.equal(await call(second, 'get', 'expired-check'), undefined);
      await call(second, 'pruneSessions');
      const expired = await db.query('SELECT sid FROM web_sessions WHERE sid=$1', ['expired-check']);
      assert.equal(expired.rows.length, 0);
      await call(second, 'destroy', 'restart-check');
      assert.equal(await call(second, 'get', 'restart-check'), undefined);
    } finally {
      await first.close();
      await second.close();
      await db.close();
    }
  });
