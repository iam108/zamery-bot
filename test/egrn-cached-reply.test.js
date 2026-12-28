'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const filename = path.join(__dirname, '../src/bot/egrn.js');
const localRequire = createRequire(filename);
const CAD = '77:17:0120316:999', GROUP = -100123, ADMIN = 444;
const pdf = Buffer.from('%PDF-1.7\n' + 'synthetic '.repeat(35) + '\n%%EOF');

async function fixture(t) {
  const { PGlite } = require(process.env.PGLITE_TEST_MODULE || '@electric-sql/pglite');
  const db = new PGlite();
  t.after(() => db.close());
  // All interactions are sequential on one in-memory connection.
  const pool = {
    async query(sql, values) {
      const result = values ? await db.query(sql, values) : (await db.exec(sql)).at(-1);
      return { ...result, rowCount: result.affectedRows };
    },
    async connect() { return { query: pool.query, release() {} }; },
  };
  const chat = { id: GROUP, type: 'supergroup' }, from = { id: 333, first_name: 'Synthetic' };
  const sends = [], replies = [], errors = [], otherChats = [], confirmations = [], receipts = [];
  let orders = 0, reads = 0, poll, message, action, cancel, retryHandler, offer, seq = 100, copyFailure;
  const telegram = {
    async sendDocument(target, file, options) {
      sends.push({ chat: String(target), pdf: typeof file === 'string' ? file : file.source,
        reply: options?.reply_parameters?.message_id });
      return { message_id: ++seq, document: { file_id: 'synthetic-original', mime_type: 'application/pdf' } };
    },
    async callApi(method, value) {
      assert.equal(method, 'copyMessage');
      sends.push({ chat: String(value.chat_id), source: String(value.from_chat_id), id: value.message_id,
        reply: value.reply_parameters?.message_id });
      if (copyFailure) {
        const error = copyFailure;
        copyFailure = null;
        throw error;
      }
      receipts.push(++seq);
      return { message_id: seq };
    },
    async sendMessage(target, text, options) {
      if (Number(target) !== GROUP) otherChats.push(target);
      const sent = { chat: { id: target, type: chat.type }, text, message_id: ++seq, reply_markup: options?.reply_markup };
      if (sent.reply_markup && options.reply_to_message_id) {
        sent.reply_to_message = { chat, message_id: options.reply_to_message_id, text: CAD };
        offer = sent;
      } else replies.push(text);
      return sent;
    },
    async editMessageText(target) { if (Number(target) !== GROUP) otherChats.push(target); },
  };
  async function start() {
    const sandbox = {
      module: { exports: {} }, Buffer, URL, AbortSignal,
      process: { env: { EGRN_TOKEN: 'synthetic', EGRN_DECLARANT_ID: '1', EGRN_CHAT_ID: String(GROUP), ADMIN_TG_IDS: String(ADMIN) } },
      console: { log() {}, error(...args) { errors.push(args); } },
      setTimeout(fn) { poll = fn; }, setInterval() {},
      require(name) { return name === '../db/pool' ? pool : localRequire(name); },
      async fetch() { return Response.json({ id_statement: 7000 + ++orders }); },
      async status(id) {
        reads++;
        return { id_req: id, status: [{ type: 'processed', file: pdf.toString('base64') }] };
      },
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8') + '\napiStatus = status; module.exports.ensureTables = ensureTables;', sandbox, { filename });
    const api = sandbox.module.exports;
    api.setupEgrn({
      telegram, hears() {},
      command(name, handler) { if (name === 'egrn_retry') retryHandler = handler; },
      on(event, handler) { if (event === 'message') message = handler; },
      action(pattern, handler) {
        if (pattern.test('eg:1:kv')) action = { pattern, handler };
        if (pattern.test('egx:1')) cancel = { pattern, handler };
      },
    });
    await api.ensureTables();
    return api;
  }

  const api = await start();
  await db.exec("CREATE TABLE staff(tg_id BIGINT PRIMARY KEY, approved BOOLEAN, role TEXT); INSERT INTO staff VALUES(111,true,'manager'),(222,true,'lawyer')");
  const budget = localRequire('./egrn-budget').createEgrnBudget({ pool });
  await budget.syncBalance('1000', { sourceKey: 'synthetic-opening' });
  await api.attachOrOrder({ cad: CAD, order: true, orderedBy: 111, targets: [{ chat: GROUP }, { chat: 222 }] });
  await poll();
  const original = (await db.query('SELECT * FROM egrn_orders')).rows[0];
  assert.equal(original.files_sent, 1, JSON.stringify(errors));
  assert.deepEqual(sends.find(s => s.chat === String(GROUP)).pdf, pdf);
  assert.deepEqual(sends.map(s => s.chat).sort(), [String(GROUP), '111', '222']);
  const before = await budget.snapshot();
  assert.equal(before.confirmedOrders, 1);
  sends.length = replies.length = otherChats.length = receipts.length = 0;
  const sourceId = ++seq;
  await message({ from, chat, telegram, message: { text: CAD, message_id: sourceId } }, async () => {});
  const data = offer.reply_markup.inline_keyboard[0][0].callback_data;
  assert.match(data, /^eg:\d+:kv$/);
  const pending = (await db.query('SELECT * FROM egrn_pending WHERE id=$1', [data.split(':')[1]])).rows[0];
  assert.equal(Number(pending.src_msg_id), sourceId);
  assert.equal(Number(pending.chat_id), GROUP);
  assert.equal(offer.reply_to_message.message_id, sourceId);
  async function click(id, onCheck, button = action, payload = data) {
    const offset = replies.length;
    await button.handler({
      from, chat, telegram, match: button.pattern.exec(payload), callbackQuery: { id, from, data: payload, message: offer },
      async answerCbQuery(text) {
        replies.push(text);
        if (onCheck && text.startsWith('Проверяю')) await onCheck();
      },
      async editMessageReplyMarkup() {},
      async reply(text, options) { replies.push(text); if (options) confirmations.push(options); },
    });
    return replies.slice(offset).join('\n');
  }
  async function retry(actor) {
    const answers = [];
    await retryHandler({
      from: { id: actor }, chat: { id: actor, type: 'private' }, telegram,
      message: { text: '/egrn_retry ' + original.id_statement, message_id: ++seq },
      async reply(text) { answers.push(text); },
    });
    return answers.join('\n');
  }
  async function checkOriginal() {
    const rows = (await db.query('SELECT * FROM egrn_orders')).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'done');
    assert.equal(rows[0].files_sent, original.files_sent);
    assert.deepEqual(rows[0].delivery_manifest, original.delivery_manifest);
    assert.deepEqual(rows[0].deliver, original.deliver);
    assert.equal(rows[0].delivery_state.inflight, undefined);
    assert.deepEqual(otherChats, []);
    assert.equal(orders, 1);
    assert.equal(reads, 1);
    assert.deepEqual(await budget.snapshot(), before);
  }
  const copy = { chat: String(GROUP), source: String(GROUP), id: original.file_msgs[0].id, reply: sourceId };
  return { sends, replies, errors, click, copy, retry, sourceId, confirmations, receipts, checkOriginal, restart: start, poll: () => poll(),
    paid: () => orders,
    force: (id, onCheck) => click(id, onCheck, action, confirmations[0].reply_markup.inline_keyboard[0][0].callback_data),
    cancel: () => click('1234567890123456794', null, cancel, 'egx:' + pending.id),
    occupy: () => db.query("UPDATE egrn_orders SET processing_token=gen_random_uuid(),processing_until=NOW()+INTERVAL '1 minute' WHERE id=$1", [original.id]),
    expireOriginal: () => db.query("UPDATE egrn_orders SET created_at=NOW()-INTERVAL '31 days' WHERE id=$1", [original.id]),
    failNextCopy(error) { copyFailure = error; } };
}

const success = /(?:выписка|копия|файл|документ) (?:успешно )?(?:отправлен|доставлен)/i;
const failure = /не (?:уда|отправ|достав|подтверж|получ|приня|смог)|ошиб|отклонил|повторите/i;
test('each explicit request for a cached group PDF delivers once without charging or notifying other recipients', { timeout: 30000 }, async t => {
  const h = await fixture(t);
  const first = await h.click('1234567890123456781');
  const afterFirst = h.sends.length;
  const second = await h.click('1234567890123456782');
  const afterSecond = h.sends.length;
  await h.restart();
  const replay = await h.click('1234567890123456781'); // Telegram replay, not a new click.
  await h.checkOriginal();
  await h.poll();
  assert.deepEqual(h.errors, []);
  assert.deepEqual([afterFirst, afterSecond, h.sends.length], [1, 2, 2], JSON.stringify({ sends: h.sends, replies: h.replies }));
  assert.deepEqual(h.sends, [h.copy, h.copy]);
  assert.match(first, success);
  assert.match(second, success);
  assert.match(first, /№7001 от \d{2}\.\d{2}\.\d{4}/);
  assert.deepEqual(h.confirmations.map(c => c.reply_parameters.message_id), h.receipts);
  assert.equal(h.confirmations.length, 2);
  assert.match(h.confirmations[0].reply_markup.inline_keyboard[0][0].text, /платно/i);
  assert.doesNotMatch(replay, success);
});

test('a busy cached order never promises a queued copy or resets the delivery status', { timeout: 30000 }, async t => {
  const h = await fixture(t);
  await h.occupy();
  const result = await h.click('1234567890123456792');
  assert.match(result, /обрабатывается/i);
  assert.doesNotMatch(result, /пришлю|отправлена|доставлена/i);
  assert.deepEqual(h.sends, []);
  await h.checkOriginal();
});

test('a rejected cached copy never reports success or reopens the completed supplier order', { timeout: 30000 }, async t => {
  const h = await fixture(t);
  h.failNextCopy(Object.assign(new Error('Synthetic rejection'), { response: { error_code: 403, description: 'Forbidden' } }));
  const result = await h.click('1234567890123456783');
  await h.checkOriginal();
  await h.poll();
  assert.doesNotMatch(result, success);
  assert.match(result, failure);
  assert.deepEqual(h.sends, [h.copy]);
  // Only another explicit request may send, never a poll of the old order.
  assert.match(await h.click('1234567890123456784'), success);
  await h.checkOriginal();
  assert.deepEqual(h.sends, [h.copy, h.copy]);
});

test('a lost Telegram acknowledgement blocks another copy until an administrator unlocks it, without automatic redelivery', { timeout: 30000 }, async t => {
  const h = await fixture(t);
  h.failNextCopy(Object.assign(new Error('Synthetic timeout'), { code: 'ETIMEDOUT' }));
  const result = await h.click('1234567890123456785');
  assert.doesNotMatch(result, success);
  assert.match(result, failure);
  assert.deepEqual(h.sends, [h.copy]);
  await h.restart();
  await h.poll();
  assert.doesNotMatch(await h.click('1234567890123456785'), success);
  assert.match(await h.retry(111), /администратор|нет доступа/i);
  assert.doesNotMatch(await h.click('1234567890123456786'), success);
  assert.deepEqual(h.sends, [h.copy]);
  assert.doesNotMatch(await h.retry(ADMIN), success);
  await h.checkOriginal();
  await h.poll();
  assert.deepEqual(h.sends, [h.copy], 'Unlocking the order cannot resend any document by itself');
  assert.match(await h.click('1234567890123456787'), success);
  assert.deepEqual(h.sends, [h.copy, h.copy]);
  await h.checkOriginal();
});

test('when the group original has been deleted, the retained file_id restores one PDF in reply to the cadastral number', { timeout: 30000 }, async t => {
  const h = await fixture(t);
  h.failNextCopy(Object.assign(new Error('Synthetic deletion'), {
    response: { error_code: 400, description: 'Bad Request: message to copy not found' },
  }));
  assert.match(await h.click('1234567890123456788'), success);
  await h.restart();
  await h.poll();
  assert.doesNotMatch(await h.click('1234567890123456788'), success);
  assert.deepEqual(h.sends, [h.copy, { chat: String(GROUP), pdf: 'synthetic-original', reply: h.sourceId }]);
  await h.checkOriginal();
});

test('a button used for a free copy cannot silently place a paid order when the original expires', { timeout: 30000 }, async t => {
  const h = await fixture(t);
  await h.click('1234567890123456790');
  await h.expireOriginal();
  await h.restart();
  const result = await h.click('1234567890123456791');
  await h.checkOriginal();
  assert.doesNotMatch(result, success);
  assert.match(result, /истёк|устарела|истек/i);
  assert.deepEqual(h.sends, [h.copy]);
});

test('a delayed click cannot charge after a second click served a free copy and the original expired', { timeout: 30000 }, async t => {
  const h = await fixture(t);
  let second;
  const first = await h.click('1234567890123456792', async () => {
    second = await h.click('1234567890123456793');
    await h.expireOriginal();
  });
  assert.match(second, success);
  assert.equal(h.paid(), 1, 'only the original order may be charged');
  assert.match(first, /истёк|устарела|истек/i);
  assert.deepEqual(h.sends, [h.copy]);
  await h.checkOriginal();
});

test('a delayed click cannot charge after the offer was cancelled in Telegram', { timeout: 30000 }, async t => {
  const h = await fixture(t);
  await h.expireOriginal();
  const result = await h.click('1234567890123456795', h.cancel);
  assert.match(result, /Не заказываем/);
  assert.equal(h.paid(), 1, 'a cancelled offer must not create a new paid order');
  assert.match(result, /истёк|устарела|истек/i);
  assert.deepEqual(h.sends, []);
  await h.checkOriginal();
});

test('a delayed click on the explicitly paid button respects cancellation of the original offer', { timeout: 30000 }, async t => {
  const h = await fixture(t);
  assert.match(await h.click('1234567890123456796'), success);
  const result = await h.force('1234567890123456797', h.cancel);
  assert.match(result, /Не заказываем/);
  assert.equal(h.paid(), 1, 'a cancelled offer must not create a new paid order');
  assert.match(result, /истёк|устарела|истек/i);
  await h.checkOriginal();
});

test('the explicitly paid button on a live offer still places only one new order after restart', { timeout: 30000 }, async t => {
  const h = await fixture(t);
  assert.match(await h.click('1234567890123456796'), success);
  assert.match(await h.force('1234567890123456797'), /заказана/);
  assert.equal(h.paid(), 2);
  await h.restart();
  await h.force('1234567890123456798');
  assert.equal(h.paid(), 2);
});
