'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { LISTS, checklistExists } = require('../checklists');
const { canAccessCase, checkInitData } = require('./auth');
const content = require('./checklist-share-content');
const viewPage = require('./checklist-share-view');

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const validCase = value => Number.isInteger(value) && value > 0 && value <= 2147483647;
const actions = ['share_list', 'share_grant', 'share_resend', 'share_revoke'];

// Never mix invitations into editable checklist data, receipts or case permissions.
// A restored case must be shared again, even if it has the same owner.
const ddl = `CREATE TABLE IF NOT EXISTS checklist_shares (
  case_id INT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  recipient BIGINT NOT NULL REFERENCES staff(tg_id) ON DELETE CASCADE,
  sender BIGINT NOT NULL REFERENCES staff(tg_id) ON DELETE CASCADE,
  owner_id BIGINT, checklist_key TEXT NOT NULL, recipient_role TEXT NOT NULL,
  history_length INT NOT NULL, share_id UUID UNIQUE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sending_at TIMESTAMPTZ, notified_at TIMESTAMPTZ,
  PRIMARY KEY(case_id,recipient)
);

-- A permission or assignment can change twice between two reader refreshes.
-- Discard the affected invitations at the transition, even if nobody is online.
CREATE OR REPLACE FUNCTION revoke_checklist_shares() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'cases' THEN
    DELETE FROM checklist_shares WHERE case_id=OLD.id;
  ELSE
    DELETE FROM checklist_shares WHERE recipient=OLD.tg_id OR sender=OLD.tg_id;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER checklist_share_case_change AFTER UPDATE OF lawyer_tg_id,checklist_key,data ON cases
  FOR EACH ROW WHEN (OLD.lawyer_tg_id IS DISTINCT FROM NEW.lawyer_tg_id OR
    OLD.checklist_key IS DISTINCT FROM NEW.checklist_key OR
    (NEW.data->>'_stage'='Архив' AND OLD.data->>'_stage' IS DISTINCT FROM 'Архив'))
  EXECUTE FUNCTION revoke_checklist_shares();
CREATE OR REPLACE TRIGGER checklist_share_staff_change AFTER UPDATE OF approved,role ON staff
  FOR EACH ROW WHEN (OLD.approved IS DISTINCT FROM NEW.approved OR OLD.role IS DISTINCT FROM NEW.role)
  EXECUTE FUNCTION revoke_checklist_shares();
`;

const active = `c.lawyer_tg_id IS NOT DISTINCT FROM g.owner_id AND c.checklist_key=g.checklist_key
  AND COALESCE(c.data->>'_stage','') <> 'Архив' AND v.role=g.recipient_role AND v.approved IS TRUE
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c.stage_history) WITH ORDINALITY AS ev(item,n)
    WHERE ev.n>g.history_length AND ev.item->>'to_stage'='Архив')`;

function fail(status, message) {
  throw Object.assign(new Error(message), { status, code:'CHECKLIST_SHARE' });
}
const denied = () => fail(403, 'Просмотр недоступен. Проверьте аккаунт Telegram или попросите коллегу открыть доступ заново.');
const changed = () => fail(409, 'Доступ изменился. Обновите список коллег.');

function createSharing({ pool, telegram, counts, webappUrl }) {
  let ready;
  function ensure() {
    if (!ready) ready = pool.query(ddl).catch(error => { ready = null; throw error; });
    return ready;
  }

  // This is a separate, read-only projection. In particular it must never call
  // checklist setup, recover the viewer’s local drafts or issue a print link.
  async function read(req, res) {
    res.set('Cache-Control', 'no-store');
    const { case_id, shared } = req.query;
    const viewer = checkInitData(req.get('X-Tg-Init'));
    if (!viewer || viewer.id !== req.tgUser?.id || !uuid(shared) || typeof case_id !== 'string' ||
        !validCase(Number(case_id)) || String(Number(case_id)) !== case_id || Object.keys(req.query).length !== 2) denied();
    await ensure();
    const { rows:[c] } = await pool.query(`
      SELECT c.id,c.org,c.address,c.kind,c.region,c.service,c.lawyer_name,c.checklist_key,c.data,
        g.sender,s.role,s.approved,c.lawyer_tg_id,
        (SELECT jsonb_agg(jsonb_build_object('text',r.text,'by',r.created_name,
          'date',to_char(r.remind_on,'YYYY-MM-DD'),'deadline',to_char(r.deadline,'YYYY-MM-DD'))
          ORDER BY r.remind_on,r.id) FROM case_reminders r WHERE r.case_id=c.id AND r.done=false) AS reminders
      FROM checklist_shares g JOIN cases c ON c.id=g.case_id
      JOIN staff v ON v.tg_id=g.recipient JOIN staff s ON s.tg_id=g.sender
      WHERE g.share_id=$1 AND c.id=$2 AND v.tg_id=$3 AND ${active}`, [shared,case_id,viewer.id]);
    if (!c || !canAccessCase(c, c.sender, c) || !checklistExists(c.checklist_key)) denied();
    const html = content(c, LISTS[c.checklist_key], counts(c, c.data || {}), c.reminders || []);
    // Notes and deadlines can change without incrementing checklist_revision.
    const version = createHash('sha256').update(html).digest('hex');
    if (req.body?.refresh === true) {
      return res.json({ ok:true, version, ...(version === req.body.version ? {} : { html }) });
    }
    res.set('X-LRS-Checklist-View','1').send(viewPage(c.id, shared, version, html));
  }

  async function manage(req, res) {
    res.set('Cache-Control','no-store');
    const { action, case_id:id, recipient, expectedShare } = req.body;
    const actor = req.tgUser.id;
    if (!validCase(id) || !actions.includes(action) || action !== 'share_list' && (
      typeof recipient !== 'string' || !/^[1-9]\d{0,15}$/.test(recipient) || !Number.isSafeInteger(Number(recipient)) ||
      (action === 'share_grant' ? expectedShare !== null : !uuid(expectedShare))
    )) fail(400, 'Проверьте выбранного сотрудника и клиента.');
    await ensure();
    const db = await pool.connect();
    let result, invite;
    try {
      await db.query('BEGIN');
      const c = (await db.query(`SELECT id,lawyer_tg_id,checklist_key,data->>'_stage' AS stage,
        jsonb_array_length(stage_history) AS history_length FROM cases WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      const sender = (await db.query('SELECT name,role,approved FROM staff WHERE tg_id=$1 FOR SHARE',[actor])).rows[0];
      if (!canAccessCase(sender,actor,c) || req.workspaceAccess && !await req.workspaceAccess.allowed(db)) denied();
      if (c.stage === 'Архив' || !checklistExists(c.checklist_key)) fail(409, 'Откройте активный чек-лист.');
      // Lock the selected staff row through the grant. Sharing is never a role change.
      const people = (await db.query(`SELECT v.tg_id::text AS id,v.name,v.username,v.role,
          g.share_id AS share,g.notified_at IS NOT NULL AS notified,
          s.approved AS sender_approved,s.role AS sender_role,g.sender
        FROM staff v JOIN cases c ON c.id=$1
        LEFT JOIN checklist_shares g ON g.case_id=c.id AND g.recipient=v.tg_id AND ${active}
        LEFT JOIN staff s ON s.tg_id=g.sender
        WHERE v.approved IS TRUE AND v.role IN ('lawyer','manager','auditor') AND v.tg_id>0
          AND v.tg_id<>$2 AND v.tg_id IS DISTINCT FROM c.lawyer_tg_id
          AND ($3::bigint IS NULL OR v.tg_id=$3)
        ORDER BY v.name,v.tg_id FOR SHARE OF v`, [id,actor,action === 'share_list' ? null : recipient])).rows.map(row => {
        const { sender_approved, sender_role, sender, ...person } = row;
        if (person.share && !canAccessCase({ approved:sender_approved,role:sender_role },sender,c)) {
          person.share = null; person.notified = false;
        }
        return person;
      });
      if (action === 'share_list') {
        result = { people };
      } else {
        const person = people[0];
        if (!person) denied();
        if (action === 'share_grant' && person.share) {
          result = { share:person.share, notified:person.notified };
        } else if (person.share !== expectedShare) {
          changed();
        } else if (action === 'share_revoke') {
          await db.query('DELETE FROM checklist_shares WHERE case_id=$1 AND recipient=$2 AND share_id=$3',[id,recipient,expectedShare]);
          result = {};
        } else {
          const share = expectedShare || randomUUID();
          if (action === 'share_grant') {
            await db.query(`INSERT INTO checklist_shares
                (case_id,recipient,sender,owner_id,checklist_key,recipient_role,history_length,share_id,sending_at)
              VALUES($1,$2,$3,$4,$5,$6,$7,$8,NOW())
              ON CONFLICT(case_id,recipient) DO UPDATE SET sender=EXCLUDED.sender,owner_id=EXCLUDED.owner_id,
              checklist_key=EXCLUDED.checklist_key,recipient_role=EXCLUDED.recipient_role,
              history_length=EXCLUDED.history_length,share_id=EXCLUDED.share_id,
              created_at=NOW(),sending_at=NOW(),notified_at=NULL`,
              [id,recipient,actor,c.lawyer_tg_id,c.checklist_key,person.role,c.history_length,share]);
          } else {
            const retry = await db.query(`UPDATE checklist_shares SET sending_at=NOW()
              WHERE share_id=$1 AND (sending_at IS NULL OR sending_at<NOW()-INTERVAL '1 minute') RETURNING share_id`,[share]);
            if (!retry.rows.length) fail(409,'Приглашение уже отправляется. Проверьте доступ через минуту.');
          }
          result = { share, notified:false };
          invite = sender.name || 'Коллега';
        }
      }
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { db.release(); }

    // No DB locks during Telegram I/O. The plain invitation carries no client
    // data or author credentials. Opening it always rechecks current access.
    if (invite) {
      const url = String(webappUrl || '').replace(/\/$/,'') + '/checklist?case_id=' + id + '&shared=' + result.share;
      try {
        const receipt = await telegram.sendMessage(recipient,
          String(invite).slice(0,120) + ' делится с вами чек-листом клиента №' + id + '.\nТолько просмотр. Изменения появятся автоматически.',
          { reply_markup:{ inline_keyboard:[[{text:'Открыть чек-лист',web_app:{ url }}]] } });
        result.notified = Number.isSafeInteger(receipt?.message_id) && receipt.message_id > 0 &&
          (receipt.chat?.id == null || String(receipt.chat.id) === recipient);
      } catch (_) { result.notified = false; }
      const ack = await pool.query(`UPDATE checklist_shares SET sending_at=NULL,
        notified_at=CASE WHEN $2 THEN NOW() ELSE notified_at END WHERE share_id=$1 RETURNING share_id`,
        [result.share,result.notified]);
      if (!ack.rows.length) changed();
    }
    return res.json({ ok:true, ...result });
  }

  return { manage, read };
}

module.exports = { createSharing, actions, uuid, DDL:ddl };
