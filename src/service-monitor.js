'use strict';

// This is a per-process diagnostic, not persistent evidence of delivery.
// Only a completed HTTP response is counted, never a request or a rejected token.
function createMonitor(now = Date.now) {
  const started = now(), sweeps = new Map(), mac = new Map();
  return {
    begin(key) {
      const current = { ...sweeps.get(key), started: now(), state: 'running' };
      sweeps.set(key, current);
      return ok => {
        if (sweeps.get(key) !== current) return;
        current.state = ok ? 'ok' : 'error';
        if (ok) current.success = now();
      };
    },
    workspace(id) { mac.set(String(id), now()); },
    snapshot(id) {
      const result = { started, mac: mac.get(String(id)) };
      for (const [key, period] of [['reminders', 10], ['egrn', 3]]) {
        const sweep = sweeps.get(key);
        const silence = now() - (sweep?.started ?? started);
        result[key] = { state: silence > (2 * period + 1) * 60000 ? 'late' : sweep?.state || 'starting',
          success: sweep?.success };
      }
      return result;
    },
  };
}

// A slow pool must not accumulate one new query for every readiness probe.
// Keep the response generic: operational data is private to the admin chat.
function databaseHealth(pool, timeout = 2500) {
  let pending;
  return async (_req, res) => {
    pending ||= Promise.resolve().then(() => pool.query({ text: 'SELECT 1 AS ready', query_timeout: timeout }))
      .then(result => result.rows[0]?.ready === 1).catch(() => false).finally(() => { pending = undefined; });
    let timer;
    const ok = await Promise.race([pending, new Promise(resolve => {
      timer = setTimeout(() => resolve(false), timeout);
    })]);
    clearTimeout(timer);
    res.set('Cache-Control', 'no-store').status(ok ? 200 : 503).json({ ok, ts: Date.now() });
  };
}

module.exports = { createMonitor, databaseHealth };
