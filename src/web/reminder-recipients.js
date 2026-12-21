'use strict';

const { canAccessCase, canManageCases } = require('./auth');
const { RETRY_MS } = require('./reminder-delivery');

function recipientIds(values) {
  return [...new Set(values.filter(value => /^[1-9]\d*$/.test(String(value))).map(String))];
}

async function loadRecipientAccess(db, client, creators = [], now = Date.now(), gate = {}) {
  const creatorIds = recipientIds(creators);
  try {
    // The owner and staff permissions must come from one statement snapshot.
    // Reusing an earlier case object could authorize its former lawyer after
    // reassignment while the staff lookup was waiting on PostgreSQL.
    // Both completion and deadline edits must be visible to the last
    // owner/staff check before each recipient's message.
    const activeReminder = gate.reminderId != null;
    const rows = client ? (await db.query(`SELECT to_jsonb(c) AS access_case,s.*${activeReminder ? ',r.deadline AS reminder_deadline' : ''}
      FROM cases c
      ${activeReminder ? 'JOIN case_reminders r ON r.id=$3 AND r.case_id=c.id AND r.done=false' : ''}
      LEFT JOIN staff s ON s.tg_id=c.lawyer_tg_id OR s.tg_id=ANY($2::bigint[])
      WHERE c.id=$1`,
    activeReminder ? [client.id,creatorIds,gate.reminderId] : [client.id,creatorIds])).rows : [];
    const current = rows[0]?.access_case || null;
    const ids = recipientIds([current?.lawyer_tg_id,...creatorIds]);
    const paused = current?.data?._stage === 'Архив';
    // Archiving pauses queued notifications, not the reminder or its receipts.
    // Evaluate this in the same final snapshot as assignment and staff access,
    // including the before-send check after an earlier recipient was notified.
    const allowed = activeReminder && paused ? [] : ids.filter(id => canAccessCase(rows.find(actor => String(actor.tg_id) === id), id, current));
    // Keep the full case snapshot separate: persisting it under delivery would
    // recursively duplicate that case's own delivery and handoff checkpoints.
    return { client: current, reminderDeadline: rows[0]?.reminder_deadline,
      access: { checked: true, checked_at: now, next_at: now+RETRY_MS, paused,
      allowed, excluded: ids.filter(id => !allowed.includes(id)) } };
  } catch (_) {
    // Absence of current staff evidence never grants a send permission.
    return { client, access: { checked: false, checked_at: now, next_at: now+RETRY_MS, allowed: [], excluded: [] } };
  }
}

async function completeReminder(db, reminderId, actorId, workspace) {
  if (!/^[1-9]\d*$/.test(String(reminderId)) || !Number.isSafeInteger(Number(reminderId)) || Number(reminderId)>2147483647 ||
      !/^[1-9]\d*$/.test(String(actorId)) || !Number.isSafeInteger(Number(actorId))) return false;
  // The mutation uses current approval, role and assignment together. A read
  // that preceded a SQL wait cannot authorize a former owner or revoked staff.
  const admin = canManageCases({ approved: true, role: 'auditor' }, actorId);
  const result = await db.query(`UPDATE case_reminders AS reminder SET done=true
    FROM cases c,staff actor WHERE reminder.id=$1 AND c.id=reminder.case_id
      AND COALESCE(c.data->>'_stage','') <> 'Архив'
      AND actor.tg_id=$2 AND actor.approved=true
      AND (actor.role='manager' OR $3::boolean OR actor.role='lawyer' AND c.lawyer_tg_id=actor.tg_id)
      ${workspace ? `AND c.id=$4 AND c.lawyer_tg_id=actor.tg_id AND actor.role='lawyer'
        AND EXISTS (SELECT 1 FROM workspace_sessions w WHERE w.token_digest=$5 AND w.staff_id=actor.tg_id
          AND w.revoked_at IS NULL AND w.expires_at>clock_timestamp())` : ''}
    RETURNING reminder.id`, [Number(reminderId), actorId, admin, ...(workspace ? [workspace.caseId, workspace.digest] : [])]);
  return result.rows.length > 0;
}

// Authorization, the stored deadline and the active state must refer to the
// same revision of the reminder, case and staff member at the time of writing.
function canEditDeadline(actor, actorId, client, reminder) {
  return client?.data?._stage !== 'Архив' && !reminder.done && canAccessCase(actor, actorId, client) &&
    ((actor.role === 'lawyer' && String(client.lawyer_tg_id) === String(actorId)) ||
     String(reminder.created_by) === String(actorId));
}

async function setDeadline(pool, actorId, { case_id, id, deadline, expectedDeadline }, workspace) {
  const connection = await pool.connect();
  try {
    await connection.query('BEGIN');
    const row = (await connection.query(`
      SELECT r.id,r.done,r.created_by,to_char(r.remind_on,'YYYY-MM-DD') AS day,
        to_char(r.deadline,'YYYY-MM-DD') AS deadline, c.lawyer_tg_id, c.data->>'_stage' AS stage,
        actor.role,actor.approved
      FROM case_reminders r JOIN cases c ON c.id=r.case_id JOIN staff actor ON actor.tg_id=$3
      WHERE r.id=$1 AND c.id=$2
      FOR SHARE OF c,actor FOR UPDATE OF r`, [id,case_id,actorId])).rows[0];
    if (!row || (workspace && !await workspace.allowed(connection)) || !canEditDeadline(row, actorId, { lawyer_tg_id: row.lawyer_tg_id, data: { _stage: row.stage } }, row)) {
      await connection.query('ROLLBACK');
      return { status: 403, error: 'Срок недоступен для изменения. Обновите чек-лист.' };
    }
    if (deadline && deadline < row.day) {
      await connection.query('ROLLBACK');
      return { status: 400, error: 'Укажите срок выполнения не раньше напоминания.' };
    }
    // Replaying the same change after a lost response must not rearm the notification.
    if (row.deadline !== deadline) {
      if (row.deadline !== expectedDeadline) {
        await connection.query('ROLLBACK');
        return { status: 409, error: 'Срок уже изменён. Проверьте актуальную дату в списке.' };
      }
      await connection.query('UPDATE case_reminders SET deadline=$2 WHERE id=$1', [id,deadline]);
    }
    await connection.query('COMMIT');
    return { status: 200, id: row.id, deadline };
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { connection.release(); }
}

module.exports = { loadRecipientAccess, recipientIds, completeReminder, canEditDeadline, setDeadline };
