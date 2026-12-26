'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { LISTS, checklistExists } = require('../checklists');
const { checkInitData, clientScript } = require('./auth');
const { uuid } = require('./checklist-sharing');
const { createAssembler } = require('./case-folder-parts');

const ownerActions = ['folder_list','folder_upload','folder_send','folder_share','folder_revoke',
  'folder_resend','folder_assign','folder_cancel','folder_review'];
const actions = [...ownerActions, 'folder_ordered'];

// An invitation is bound to an employee and case. A checklist invitation
// neither creates nor implies a folder invitation.
const ddl = `
  CREATE TABLE IF NOT EXISTS case_folder_links (
    id UUID PRIMARY KEY, case_id INT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    sender BIGINT NOT NULL REFERENCES staff(tg_id) ON DELETE CASCADE,
    recipient BIGINT NOT NULL REFERENCES staff(tg_id) ON DELETE CASCADE,
    recipient_role TEXT NOT NULL, owner_id BIGINT, checklist_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('reader','task')),
    live BOOLEAN NOT NULL DEFAULT FALSE, files UUID[] NOT NULL DEFAULT '{}',
    slot TEXT, title TEXT, due DATE, state TEXT, comment TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), revoked_at TIMESTAMPTZ,
    sending_at TIMESTAMPTZ, notified_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS case_folder_active ON case_folder_links(case_id) WHERE revoked_at IS NULL;

  -- Close old invitations permanently, even if the previous role, lawyer or
  -- checklist is restored before the next request.
  CREATE OR REPLACE FUNCTION revoke_case_folder_links() RETURNS TRIGGER LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_TABLE_NAME = 'cases' THEN
      UPDATE case_folder_links SET revoked_at=now() WHERE case_id=OLD.id AND revoked_at IS NULL;
    ELSE
      UPDATE case_folder_links SET revoked_at=now()
        WHERE (recipient=OLD.tg_id OR sender=OLD.tg_id) AND revoked_at IS NULL;
    END IF;
    RETURN NEW;
  END $$;
  CREATE OR REPLACE TRIGGER case_folder_change AFTER UPDATE OF lawyer_tg_id,checklist_key,data ON cases
    FOR EACH ROW WHEN (OLD.lawyer_tg_id IS DISTINCT FROM NEW.lawyer_tg_id OR
      OLD.checklist_key IS DISTINCT FROM NEW.checklist_key OR
      (NEW.data->>'_stage'='Архив' AND OLD.data->>'_stage' IS DISTINCT FROM 'Архив'))
    EXECUTE FUNCTION revoke_case_folder_links();
  CREATE OR REPLACE TRIGGER case_folder_staff_change AFTER UPDATE OF approved,role ON staff
    FOR EACH ROW WHEN (OLD.approved IS DISTINCT FROM NEW.approved OR OLD.role IS DISTINCT FROM NEW.role)
    EXECUTE FUNCTION revoke_case_folder_links();
`;

function isOwner(c, staff, id) {
  return staff?.approved === true && (
    (staff.role === 'lawyer' && String(c.lawyer_tg_id) === String(id)) ||
    String(process.env.ADMIN_TG_IDS || '').split(/[\s,;]+/).includes(String(id))
  );
}

function slotsFor(key) {
  const labels = LISTS[key].sections.flatMap(section => section.i || []).find(item => item.t === 'docs')?.o || [];
  const slots = labels.map(label => ({ key:createHash('sha256').update(label).digest('hex').slice(0,16), label }));
  if (!labels.some(label => /отсутствии задолженности/i.test(label))) slots.push({ key:'certificate', label:'Справка об отсутствии задолженности' });
  slots.push({ key:'other', label:'Другие документы' });
  return slots;
}

// Keep sections from a previous template visible by their original name.
// Never include a document in a ZIP or live view under an invisible section.
const knownLabels = new Map(Object.keys(LISTS).flatMap(key => slotsFor(key)).map(s => [s.key,s.label]));
function addPreviousSlots(slots,files) {
  const keys = new Set(slots.map(s => s.key));
  for (const {slot} of files) {
    if (keys.has(slot)) continue;
    keys.add(slot);
    slots.push({key:slot, label:(knownLabels.get(slot) || 'Документы') + ' (прежний чек-лист)'});
  }
}

function fail(status, message) { throw Object.assign(new Error(message), { status }); }
const denied = () => fail(403,'Папка недоступна. Проверьте аккаунт Telegram или попросите открыть доступ заново.');
const changed = () => fail(409,'Состав папки или доступ изменился. Обновите папку и повторите действие.');
const invalid = () => fail(400,'Проверьте выбранное дело, документ и сотрудника.');
const validId = id => Number.isInteger(id) && id > 0 && id <= 2147483647;
function sameFiles(ids, files) {
  return Array.isArray(ids) && ids.length === files.length && new Set(ids).size === ids.length &&
    ids.every(id => uuid(id) && files.includes(id));
}
function text(value, limit, required = true) {
  if (typeof value !== 'string' || value.length > limit || value.includes('\0') || (required && !value.trim())) invalid();
  return value.trim();
}

function createFolder({ pool, telegram, webappUrl }) {
  const storage = require('./case-folder-files');
  const assemble = createAssembler();
  let ready;
  function ensure() {
    return ready ||= pool.query(ddl + '\n' + storage.ddl).catch(error => { ready = null; throw error; });
  }

  // Every operation checks current identity and entitlements under the same
  // lock as the changes. No Telegram/network calls while holding row locks.
  async function access(req, body, run) {
    const { case_id:caseId, token, action } = body;
    if (!validId(caseId) || !actions.includes(action)) invalid();
    const actor = String(req.tgUser.id);
    if (token != null && (!uuid(token) || req.workspaceAccess ||
        checkInitData(req.get('X-Tg-Init'))?.id !== req.tgUser.id)) denied();
    await ensure();
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const lock = ['folder_list','folder_send'].includes(action) ? 'FOR SHARE' : 'FOR UPDATE';
      const c = (await db.query(`SELECT id,lawyer_tg_id,org,address,checklist_key,data->>'_stage' AS stage
        FROM cases WHERE id=$1 ${lock}`,[caseId])).rows[0];
      if (!c || c.stage === 'Архив' || !checklistExists(c.checklist_key)) denied();
      const staff = (await db.query('SELECT role,name,approved FROM staff WHERE tg_id=$1 FOR SHARE',[actor])).rows[0];
      if (!staff?.approved || (req.workspaceAccess && !await req.workspaceAccess.allowed(db))) denied();
      if (token == null && !isOwner(c,staff,actor)) denied();
      const rows = (await db.query(`SELECT g.id,g.sender::text,g.recipient::text,g.kind,g.live,g.files,
        g.slot,g.title,to_char(g.due,'YYYY-MM-DD') AS due,g.state,g.comment,
        g.notified_at IS NOT NULL AS notified,s.approved,s.role
        FROM case_folder_links g JOIN staff s ON s.tg_id=g.sender JOIN staff v ON v.tg_id=g.recipient
        WHERE g.case_id=$1 AND g.revoked_at IS NULL AND g.owner_id IS NOT DISTINCT FROM $2::bigint
          AND g.checklist_key=$3 AND v.approved IS TRUE AND v.role=g.recipient_role
          AND ($4::uuid IS NULL OR (g.id=$4 AND g.recipient=$5))
        ORDER BY g.created_at DESC FOR SHARE OF s,v`,[caseId,c.lawyer_tg_id,c.checklist_key,token || null,actor])).rows;
      const links = rows.filter(link => isOwner(c,link,link.sender));
      if (token != null && !links.length) denied();
      const link = token == null ? null : links[0];
      const mode = link?.kind || 'owner';
      if (mode === 'reader' && !['folder_list','folder_send'].includes(action)) denied();
      if (mode === 'task' && !['folder_list','folder_send','folder_upload','folder_ordered'].includes(action)) denied();
      if (mode === 'owner' && !ownerActions.includes(action)) denied();
      const slots = slotsFor(c.checklist_key);
      if (['folder_assign','folder_upload'].includes(action) && typeof body.slot==='string' &&
          !slots.some(s => s.key===body.slot)) {
        const previous = await db.query('SELECT slot FROM case_folder_files WHERE case_id=$1 AND slot=$2 LIMIT 1',[caseId,body.slot]);
        addPreviousSlots(slots,previous.rows);
      }
      const result = await run({ db,caseId,c,actor,staff,mode,links,link,slots,body });
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { db.release(); }
  }

  async function visibleFiles({ db,caseId,mode,actor,link }) {
    const params = [caseId];
    let predicate = '';
    if (mode === 'reader') {
      if (link.live) predicate = "AND f.state='accepted'";
      else {
        predicate = "AND f.id=ANY($2::uuid[]) AND f.state IN ('accepted','superseded')";
        params.push(link.files);
      }
    } else if (mode === 'task') {
      predicate = 'AND f.task_id=$2 AND f.actor=$3';
      params.push(link.id,actor);
    }
    const rows = (await db.query(`SELECT f.id,f.slot,f.name,f.path,f.bytes,f.created_at,f.version,
      f.state,f.comment,f.task_id,s.name AS author FROM case_folder_files f
      LEFT JOIN staff s ON s.tg_id=f.actor WHERE f.case_id=$1 ${predicate}
      ORDER BY f.created_at DESC,f.id`,params)).rows;
    // A snapshot stays usable after a new revision supersedes that file.
    if (mode === 'reader') return rows.map(file => ({ ...file,state:'accepted',comment:'',task_id:null }));
    return rows;
  }

  async function list(ctx) {
    const { db,c,actor,mode,link,links,slots } = ctx;
    const people = mode !== 'owner' ? [] : (await db.query(`SELECT tg_id::text AS id,name,role FROM staff
      WHERE approved IS TRUE AND role IN ('lawyer','manager','auditor') AND tg_id>0
      AND tg_id<>$1 AND tg_id IS DISTINCT FROM $2::bigint ORDER BY name,tg_id`,[actor,c.lawyer_tg_id])).rows;
    const files = await visibleFiles(ctx);
    const shares = mode !== 'owner' ? [] : links.filter(l => l.kind==='reader')
      .map(({id,recipient,files,live,notified}) => ({id,recipient,files,live,notified}));
    const tasks = links.filter(l => l.kind==='task')
      .map(({id,recipient,slot,title,due,state,comment,notified}) => ({id,recipient,slot,title,due,state,comment,notified}));
    if (link?.slot) addPreviousSlots(slots,[link]);
    addPreviousSlots(slots,files);
    if (mode==='owner') {
      const currentTasks = new Set(tasks.map(task => task.id));
      for (const f of files) {
        if (f.state==='review' && !currentTasks.has(f.task_id)) {
          f.state='returned';
          f.comment='Доступ по поручению закрыт. Файл не принят.';
        }
      }
    }
    const visibleSlots = slots.filter(s => mode==='owner' || link.live || s.key===link.slot || files.some(f => f.slot===s.key));
    return {mode,org:c.org,address:c.address,live:!!link?.live,slots:visibleSlots,files,people,shares,tasks};
  }

  async function invite(ctx) {
    const {db,c,actor,caseId,body,slots,links} = ctx;
    const {recipient,action,expected} = body;
    if (typeof recipient !== 'string' || !/^[1-9]\d{0,15}$/.test(recipient) ||
        !Number.isSafeInteger(Number(recipient)) || recipient===actor || recipient===String(c.lawyer_tg_id)) invalid();
    const person = (await db.query('SELECT role,approved FROM staff WHERE tg_id=$1 FOR SHARE',[recipient])).rows[0];
    if (!person?.approved || !['manager','lawyer','auditor'].includes(person.role)) denied();
    const task = action==='folder_assign';
    let title, due, slot, live=false, files=[];
    if (task) {
      if (person.role!=='manager') denied();
      slot=body.slot;
      if (!slots.some(s => s.key===slot)) invalid();
      title=text(body.title,300);
      due=body.due;
      if (typeof due!=='string' || !/^20\d\d-\d\d-\d\d$/.test(due) ||
          !Number.isFinite(Date.parse(due)) || new Date(due).toISOString().slice(0,10)!==due) invalid();
      const existing = links.find(l => l.kind==='task' && l.slot===slot && l.state!=='accepted');
      if (existing) {
        if (existing.recipient===recipient && existing.title===title && existing.due===due)
          return {id:existing.id,notified:existing.notified};
        fail(409,'По этому документу уже есть поручение. Сначала завершите или отмените его.');
      }
    } else {
      live=body.live ?? false;
      files=body.files;
      if (typeof live!=='boolean' || !Array.isArray(files) || files.length>1000 ||
          (live ? files.length!==0 : files.length===0) || !sameFiles(files,files)) invalid();
      if (!live) {
        const accepted = (await visibleFiles(ctx)).filter(f => f.state==='accepted').map(f => f.id);
        if (!files.every(id => accepted.includes(id))) changed();
      }
      const existing = links.find(l => l.kind==='reader' && l.recipient===recipient);
      if (existing && existing.live===live && sameFiles(files,existing.files))
        return {id:existing.id,notified:existing.notified};
      if (expected !== (existing?.id ?? null)) changed();
      if (existing) await db.query('UPDATE case_folder_links SET revoked_at=now() WHERE id=$1',[existing.id]);
    }
    const id = randomUUID();
    await db.query(`INSERT INTO case_folder_links
      (id,case_id,sender,recipient,recipient_role,owner_id,checklist_key,kind,live,files,slot,title,due,state,sending_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,now())`,
      [id,caseId,actor,recipient,person.role,c.lawyer_tg_id,c.checklist_key,task?'task':'reader',
        live,files,slot,title,due,task?'assigned':null]);
    return {id,notice:{id,recipient,task,invite:true}};
  }

  async function changeLink({db,caseId,links,body}) {
    const {action,id}=body;
    const target=links.find(l => l.id===id);
    if (!target) changed();
    const task=target.kind==='task';
    const notice={id,task,recipient:target.recipient};
    if (action==='folder_resend') {
      const result=await db.query(`UPDATE case_folder_links SET sending_at=now()
        WHERE id=$1 AND (sending_at IS NULL OR sending_at<now()-INTERVAL '1 minute') RETURNING id`,[id]);
      if (!result.rows.length) fail(409,'Приглашение уже отправляется. Проверьте доставку через минуту.');
      return {id,notice:{...notice,invite:true}};
    }
    if (action==='folder_review') {
      if (!task || target.state!=='review' || typeof body.accept!=='boolean') changed();
      const pending=(await db.query("SELECT id FROM case_folder_files WHERE case_id=$1 AND task_id=$2 AND state='review'",
        [caseId,id])).rows.map(f => f.id);
      if (!pending.length || !sameFiles(body.files,pending)) changed();
      const accept=body.accept, comment=text(body.comment ?? '',1000,!accept);
      await storage.review(db,{caseId,taskId:id,accept,comment});
      await db.query('UPDATE case_folder_links SET state=$2,comment=$3 WHERE id=$1',[id,accept?'accepted':'returned',comment]);
      return {notice:{...notice,message:accept?'Юрист принял документы.':'Юрист вернул документы на доработку. Комментарий доступен в поручении.'}};
    }
    if ((action==='folder_cancel')!==task) invalid();
    if (task && target.state==='review')
      await storage.review(db,{caseId,taskId:id,accept:false,comment:'Поручение отменено'});
    await db.query('UPDATE case_folder_links SET revoked_at=now() WHERE id=$1',[id]);
    return {};
  }

  async function upload(ctx, workspace) {
    const {db,caseId,c,actor,link,slots,body}=ctx;
    const {slot}=body;
    if (link && (slot!==link.slot || link.state==='accepted')) denied();
    if (!slots.some(s => s.key===slot)) invalid();
    let data=body;
    if (body.uploadId!=null || body.index!=null || body.parts!=null) {
      if (!workspace || link) invalid();
      data=assemble(actor,body,workspace.digest);
      if (!data) return {partial:true};
    }
    const result=await storage.upload(db,{caseId,actor,slot,taskId:link?.id || null,body:data});
    if (link && link.state!=='review' && !result.duplicate) {
      await db.query("UPDATE case_folder_links SET state='review',comment='' WHERE id=$1",[link.id]);
      result.notice={id:link.id,toOwner:true,recipient:String(c.lawyer_tg_id || link.sender),
        message:'Менеджер добавил документы. Откройте папку дела для проверки.'};
    }
    return result;
  }

  async function selected(ctx) {
    const {mode,body,slots,c,actor,caseId}=ctx;
    const zip=body.zip===true;
    if (zip && mode==='task') denied();
    if (zip ? body.file!=null : !uuid(body.file)) invalid();
    const files=(await visibleFiles(ctx)).filter(f => zip ? f.state==='accepted' : f.id===body.file);
    if (!files.length) {
      if (zip) fail(409,'В папке пока нет принятых документов.');
      denied();
    }
    addPreviousSlots(slots,files);
    const labels = new Map(slots.map(s => [s.key,s.label]));
    return {caseId,actor,org:c.org,zip,files:files.map(f => ({...f,label:labels.get(f.slot) || 'Другие документы'}))};
  }

  async function notify(req,body,notice) {
    const { id,recipient,task,invite,toOwner }=notice;
    const current=await access(req,body,async ({db,c,links}) => {
      const link=links.find(l => l.id===id);
      if (!link || (!toOwner && link.recipient!==recipient)) changed();
      if (toOwner) {
        const staff=(await db.query('SELECT approved,role FROM staff WHERE tg_id=$1',[recipient])).rows[0];
        if (!isOwner(c,staff,recipient)) denied();
      }
      return link;
    });
    const suffix=toOwner?'':'&folder='+id;
    const url=String(webappUrl || '').replace(/\/$/,'')+'/checklist?case_id='+body.case_id+suffix;
    const message=notice.message || (task?'Вам поручили подготовить документы.':
      current.live?'Вам открыли общую папку. Новые принятые документы появятся автоматически.':
        'Вам открыли доступ к выбранным версиям документов.');
    let sent=false;
    try {
      const receipt=await telegram.sendMessage(recipient,'Дело №'+body.case_id+'. '+message,
        {reply_markup:{inline_keyboard:[[{text:toOwner?'Открыть чек-лист':task?'Открыть поручение':'Открыть папку',web_app:{url}}]]}});
      sent=Number.isSafeInteger(receipt?.message_id) && receipt.message_id>0 &&
        (receipt.chat?.id==null || String(receipt.chat.id)===recipient);
    } catch { /* The grant is durable even if Telegram is unavailable. */ }
    if (invite) await pool.query(`UPDATE case_folder_links SET sending_at=NULL,
      notified_at=CASE WHEN $2 THEN now() ELSE notified_at END WHERE id=$1`,[id,sent]);
    return sent;
  }

  async function manage(req,res) {
    res.set('Cache-Control','no-store');
    const body=req.body;
    const result=await access(req,body,async ctx => {
      switch (body.action) {
        case 'folder_list': return list(ctx);
        case 'folder_upload': return upload(ctx,req.workspaceAccess);
        case 'folder_send': return {download:await selected(ctx)};
        case 'folder_share':
        case 'folder_assign': return invite(ctx);
        case 'folder_ordered':
          if (!['assigned','ordered','returned'].includes(ctx.link.state)) changed();
          await ctx.db.query("UPDATE case_folder_links SET state='ordered' WHERE id=$1",[ctx.link.id]);
          return {};
        default: return changeLink(ctx);
      }
    });
    const {download,notice,...data}=result;
    if (download) {
      const authorize=async () => {
        const latest=await access(req,body,selected);
        if (!sameFiles(latest.files.map(f => f.id),download.files.map(f => f.id))) changed();
      };
      Object.assign(data,await storage.send(pool,{...download,telegram,authorize}));
    }
    if (notice) data.notified=await notify(req,body,notice);
    res.json({ok:true,...data});
  }

  async function read(req,res) {
    res.set('Cache-Control','no-store');
    const {case_id,folder}=req.query;
    if (typeof case_id!=='string' || String(Number(case_id))!==case_id || !uuid(folder) ||
        Object.keys(req.query).length!==2) denied();
    await access(req,{case_id:Number(case_id),token:folder,action:'folder_list'},async () => {});
    const ui=require('./case-folder-ui');
    res.set('X-LRS-Checklist-View','1').send(
      '<!doctype html><html lang="ru"><head><meta charset="utf-8">'+
      '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'+
      '<title>Папка дела</title><script async src="https://telegram.org/js/telegram-web-app.js"></script>'+
      '<script>'+clientScript()+'</script><style>body{margin:0;background:#f4f6fa;font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}'+
      ui.css+'</style></head><body>'+ui.panel+'<script>('+ui.client.toString()+')('+case_id+','+JSON.stringify(folder)+');</script></body></html>');
  }
  return {manage,read};
}

module.exports={ createFolder, ownerActions, isOwner, slotsFor };
