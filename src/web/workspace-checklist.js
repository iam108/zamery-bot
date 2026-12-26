'use strict';

const { bearerDigest, workspaceAccount } = require('./workspace');
const parseJSON = require('express').json({ limit: '50mb' });

// No other staff route accepts the Mac's session. In particular a workspace
// approver who is also a bot admin still edits only their own active cases.
const routes = new Set([
  'POST /checklist/view',
  'POST /api/checklist/save',
  'POST /api/checklist/request',
  'POST /api/checklist/printlink',
  'GET /api/checklist/reminders',
  'POST /api/checklist/reminders',
  'POST /api/checklist/reminders/done',
]);

function id(value) {
  return ['number', 'string'].includes(typeof value) && /^[1-9]\d{0,9}$/.test(value) &&
    Number(value) <= 2147483647 ? Number(value) : null;
}

function target(route, req, caseId) {
  const q = req.query, body = req.body || {};
  const view = route === 'POST /checklist/view', list = route === 'GET /api/checklist/reminders';
  if (Array.isArray(body) || typeof body !== 'object') return null;
  if (Object.hasOwn(body, 'case_id') && id(body.case_id) !== caseId) return null;
  if (view || list) {
    if (id(q.case_id) !== caseId) return null;
    const params = Object.keys(q).filter(key => key !== 'case_id');
    if (!params.length) return {};
    if (!view || params.length !== 1) return null;
    if ((q.setup === '1' || q.sync === '1') && id(body.case_id) === caseId) return {};
    if (q.manage === '1' && body.action === 'archive_client') return {};
    return null;
  }
  if (Object.keys(q).length) return null;
  const done = route === 'POST /api/checklist/reminders/done';
  if (!done && id(body.case_id) !== caseId) return null;
  if (route === 'POST /api/checklist/request' && body.action != null &&
      !['get_rework', 'return_for_rework', ...require('./checklist-sharing').actions,
        ...require('./case-folder').ownerActions].includes(body.action)) return null;
  if (done || route === 'POST /api/checklist/reminders' && body.action === 'deadline') {
    const reminderId = id(body.id);
    return reminderId ? { reminderId } : null;
  }
  if (route === 'POST /api/checklist/reminders' && (body.action != null || body.id != null)) return null;
  return {};
}

const owner = `s.approved IS TRUE AND s.role='lawyer' AND s.tg_id=c.lawyer_tg_id
  AND w.revoked_at IS NULL AND w.expires_at>clock_timestamp() AND COALESCE(c.data->>'_stage','') <> 'Архив'`;

function scopeFor(pool, digest, caseId, actorId, reminderId) {
  // Lock only inside an existing short transaction, after its case lookup.
  // Never hold these locks while talking to Telegram.
  async function allowed(connection) {
    const result = await (connection || pool).query(`
      SELECT c.id FROM cases c JOIN staff s ON s.tg_id=$3
      JOIN workspace_sessions w ON w.staff_id=s.tg_id
      WHERE c.id=$2 AND w.token_digest=$1 AND ${owner}
      AND ($4::int IS NULL OR EXISTS (SELECT 1 FROM case_reminders r WHERE r.case_id=c.id AND r.id=$4))
      ${connection ? 'FOR SHARE OF c,s,w' : ''}`, [digest, caseId, actorId, reminderId || null]);
    return result.rows.length === 1;
  }
  async function recheck(res) {
    if (await allowed()) return true;
    res.status(403).json({ ok:false, code:'CASE_FORBIDDEN', error:'Доступ изменился. Обновите список клиентов.' });
    return false;
  }
  return Object.freeze({ digest, caseId, allowed, recheck });
}

async function authorize(req, res, next, pool) {
  res.set('Cache-Control', 'no-store');
  const route = req.method + ' ' + req.originalUrl.split('?')[0];
  const digest = bearerDigest(req.get('Authorization'));
  const unauthorized = () => res.status(401).json({ ok:false, code:'unauthorized', error:'Подтвердите подключение в боте.' });
  if (!digest || !routes.has(route) || ['X-Tg-Init','X-Tg-U','X-Tg-K'].some(key => req.get(key))) return unauthorized();
  const caseId = id(req.get('X-Workspace-Case'));
  const invalid = () => res.status(400).json({ ok:false, code:'invalid_case', error:'Проверьте номер клиента и данные запроса.' });
  if (!caseId) return invalid();
  const account = await workspaceAccount(pool, digest);
  const actorId = Number(account?.id);
  if (!Number.isSafeInteger(actorId) || actorId <= 0) return unauthorized();
  if (account.role !== 'lawyer') return res.status(403).json({ ok:false, code:'read_only', error:'Изменить клиента может его юрист.' });

  // setupAuth precedes the app's body parsers. Authenticate before reading a
  // payload and allow only JSON so no later parser can change the target.
  if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
    if (!req.is('application/json')) return invalid();
    const error = await new Promise(resolve => parseJSON(req, res, resolve));
    if (error) return res.status(error.status === 413 ? 413 : 400)
      .json({ ok:false, code:'invalid_body', error:'Не удалось прочитать данные чек-листа.' });
  }
  const input = target(route, req, caseId);
  if (!input) return invalid();
  const scope = scopeFor(pool, digest, caseId, actorId, input.reminderId);
  if (!await scope.allowed()) return res.status(404).json({ ok:false, code:'not_found', error:'Запись недоступна.' });
  req.workspaceCaseId = caseId;
  req.workspaceAccess = scope;
  req.staff = { tg_id:account.id, name:account.name, role:account.role, approved:true };
  req.tgUser = { id: actorId };
  next();
}

module.exports = { authorize };
