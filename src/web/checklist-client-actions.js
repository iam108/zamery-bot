'use strict';

const { STAGES } = require('../checklists');
const { canAccessCase, canManageCases } = require('./auth');
const { calendarDate } = require('../calendar-date');

const ACTIONS = new Set(['archive_client', 'restore_client']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fail(status, code, message) {
  throw Object.assign(new Error(message), { status, code });
}
function positive(value, max = Number.MAX_SAFE_INTEGER) {
  return (typeof value === 'number' || typeof value === 'string' && /^[1-9]\d*$/.test(value)) &&
    Number.isSafeInteger(Number(value)) && Number(value) > 0 && Number(value) <= max ? Number(value) : null;
}
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

// The most recent recorded transition takes precedence over a legacy button
// receipt, which can refer to an earlier archive/restore cycle.
function restorePlan(client) {
  const history = Array.isArray(client.stage_history) ? client.stage_history : [];
  const last = history.at(-1), receipt = client.data?._lastClientAction;
  const prior = last ? (last.to_stage === 'Архив' && last.from_stage) :
    (receipt?.action === 'archive_client' && receipt.from_stage);
  const stage = STAGES.includes(prior) && prior !== 'Архив' ? prior : 'Сбор документов';
  // Legacy cards can carry only the checklist copy of the deadline. The next
  // save could repopulate the SQL date, so show and confirm that date too.
  const due = ['Подано', 'Выездная проверка'].includes(stage)
    ? calendarDate(client.decision_due) || calendarDate(client.data?._decisionDue) : '';
  return { stage, due };
}

function createChecklistClientActions({ pool }) {
  return { async change(caseId, actorId, body, workspace) {
    const id = positive(caseId, 2147483647), actor = positive(actorId);
    if (!id) fail(400, 'CLIENT_ACTION_CASE_INVALID', 'Проверьте номер клиента.');
    if (!actor) fail(403, 'CASE_FORBIDDEN', 'Этот клиент недоступен вашему аккаунту.');
    if (!object(body) || !ACTIONS.has(body.action))
      fail(400, 'CLIENT_ACTION_INVALID', 'Выберите действие с клиентом.');
    if (typeof body.request_id !== 'string' || !UUID.test(body.request_id))
      fail(400, 'CLIENT_ACTION_REQUEST_REQUIRED', 'Откройте карточку заново и повторите действие.');
    if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0 || body.expectedRevision > 2147483646)
      fail(400, 'CLIENT_ACTION_REVISION_REQUIRED', 'Откройте актуальную карточку клиента перед изменением.');
    const requestId = body.request_id.toLowerCase();
    const connection = await pool.connect();
    let transaction = false;
    try {
      await connection.query('BEGIN'); transaction = true;
      const client = (await connection.query('SELECT * FROM cases WHERE id=$1 FOR UPDATE', [id])).rows[0];
      const staff = (await connection.query('SELECT * FROM staff WHERE tg_id=$1 FOR SHARE', [actor])).rows[0];
      if (!client) fail(404, 'CLIENT_ACTION_CASE_NOT_FOUND', 'Клиент не найден.');
      // The current assignment and approval gate exact replays as well as writes.
      if (!canAccessCase(staff, actor, client) || (workspace && !await workspace.allowed(connection)))
        fail(403, 'CASE_FORBIDDEN', 'Этот клиент недоступен вашему аккаунту.');
      if (client.data != null && !object(client.data))
        fail(409, 'CASE_DATA_INVALID', 'Сведения клиента требуют проверки менеджером. Данные не изменены.');
      const data = client.data || {}, revision = Number(client.checklist_revision);
      if (!Number.isSafeInteger(revision) || revision < 0 || revision > 2147483646)
        fail(409, 'CLIENT_ACTION_CONFLICT', 'Версия карточки изменилась. Откройте её заново.');
      const stage = typeof data._stage === 'string' ? data._stage : null;
      const previous = object(data._lastClientAction) ? data._lastClientAction : null;
      if (previous?.id === requestId) {
        if (previous.action !== body.action || String(previous.actor) !== String(actor))
          fail(409, 'CLIENT_ACTION_REQUEST_CHANGED', 'Эта отправка уже использована для другого действия. Откройте карточку заново.');
        if (previous.confirmed_due && previous.confirmed_due !== body.confirmedDecisionDue)
          fail(409, 'CLIENT_ACTION_REQUEST_CHANGED', 'Срок решения изменился. Откройте карточку заново.');
        if (previous.to_stage !== stage || previous.revision !== revision)
          fail(409, 'CLIENT_ACTION_CONFLICT', 'После этого действия карточка уже изменилась. Откройте её заново.');
        await connection.query('COMMIT'); transaction = false;
        return { case_id: id, stage, revision, replayed: true };
      }
      if (body.expectedRevision !== revision)
        fail(409, 'CLIENT_ACTION_CONFLICT', 'Карточка изменилась в другом окне. Откройте её заново перед продолжением.');
      const archiving = body.action === 'archive_client';
      if (archiving ? stage === 'Архив' : stage !== 'Архив')
        fail(409, 'CLIENT_ACTION_CONFLICT', archiving ? 'Клиент уже в архиве. Откройте карточку заново.' : 'Клиент уже в работе. Откройте карточку заново.');
      const restored = restorePlan(client);
      if (!archiving && restored.due && body.confirmedDecisionDue !== restored.due)
        fail(409, 'CLIENT_ACTION_DUE_REQUIRED', 'Проверьте срок решения в актуальной карточке и подтвердите возврат в работу.');
      const nextStage = archiving ? 'Архив' : restored.stage;
      const receipt = { id: requestId, action: body.action, actor: String(actor), from_stage: stage, to_stage: nextStage, revision: revision + 1 };
      if (!archiving && restored.due) receipt.confirmed_due = restored.due;
      // Modify only navigation state and its durable receipt. Files, checklist
      // answers, notes, handoff checkpoints and decision dates remain untouched.
      const saved = (await connection.query(`UPDATE cases SET
        data=jsonb_set(jsonb_set(COALESCE(NULLIF(data,'null'::jsonb),'{}'::jsonb),'{_stage}',to_jsonb($2::text),true),'{_lastClientAction}',$3::jsonb,true),
        stage_history=stage_history || jsonb_build_array(jsonb_build_object(
          'from_stage',COALESCE(NULLIF(data->>'_stage',''),'Сбор документов'),'to_stage',$2::text,
          'actor',$5::bigint::text,'name',$7::text,'source','client_action','at',clock_timestamp(),
          'revision',checklist_revision+1,'decision_due',COALESCE(to_char(decision_due,'YYYY-MM-DD'),data->>'_decisionDue'))),
        checklist_revision=checklist_revision+1
        WHERE id=$1 AND checklist_revision=$4
          AND EXISTS(SELECT 1 FROM staff current_actor WHERE current_actor.tg_id=$5 AND current_actor.approved IS TRUE
            AND (current_actor.role='manager' OR $6::boolean OR current_actor.role='lawyer' AND cases.lawyer_tg_id=current_actor.tg_id))
        RETURNING checklist_revision`, [id, nextStage, JSON.stringify(receipt), revision, actor,
          canManageCases({ approved: true, role: 'auditor' }, actor), staff.name])).rows[0];
      if (!saved) fail(403, 'CASE_FORBIDDEN', 'Доступ к клиенту изменился. Откройте карточку заново.');
      await connection.query('COMMIT'); transaction = false;
      return { case_id: id, stage: nextStage, revision: Number(saved.checklist_revision), replayed: false };
    } catch (error) {
      if (transaction) await connection.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { connection.release(); }
  } };
}

module.exports = { createChecklistClientActions, restorePlan };
