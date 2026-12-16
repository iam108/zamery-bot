'use strict';

const { isWorkday } = require('../web/handoff');

// Status only. No raw provider replies, Telegram links, case text, contact
// details, filenames or file contents are part of the diagnostic payload.
const QUEUES = `
  SELECT
    (SELECT count(*)::int FROM case_reminders r JOIN cases c ON c.id=r.case_id
      WHERE NOT r.done AND r.sent_at IS NULL AND r.remind_on <= $1::date
      AND COALESCE(c.data->>'_stage','') <> 'Архив') AS manual,
    (SELECT count(*)::int FROM cases WHERE $2::boolean
      AND data->>'_stage' IN ('Подано','Выездная проверка')
      AND decision_due <= $1::date AND (reminded_on IS NULL OR reminded_on < $1::date)) AS decisions,
    (SELECT count(*)::int FROM cases WHERE COALESCE(data->>'_stage','') <> 'Архив'
      AND data#>>'{_handoff,version}'='2' AND (
        data#>>'{_handoff,completed}' IS DISTINCT FROM 'true'
        OR COALESCE(data#>>'{_handoff,manual_review}','') NOT IN ('','false'))) AS handoffs,
    (SELECT count(*)::int FROM cases WHERE COALESCE(data->>'_stage','') <> 'Архив'
      AND data#>>'{_handoff,completed}'='true'
      AND data#>>'{_handoff,groupNotice,required}'='true'
      AND (data#>>'{_handoff,groupNotice,status}' IS DISTINCT FROM 'confirmed'
        OR COALESCE(data#>>'{_handoff,groupNotice,receipt,message_id}','') !~ '^[1-9][0-9]*$')) AS notices,
    count(*) FILTER (WHERE status='ordered' AND files_sent=0 AND created_at>now()-interval '72 hours')::int AS processing,
    count(*) FILTER (WHERE status IN ('failed','order_unknown')
      OR status='ordering' AND created_at<=now()-interval '5 minutes'
      OR status='ordered' AND (files_sent<0 OR created_at<=now()-interval '72 hours'))::int AS unresolved
  FROM egrn_orders WHERE created_at>now()-interval '30 days'`;

const array = expr => `jsonb_array_elements(CASE WHEN jsonb_typeof(${expr})='array' THEN ${expr} ELSE '[]'::jsonb END)`;
const DELIVERIES = `
  SELECT id_statement, files_sent, ordered_by, chat_id, status_msg_id, delivery_manifest,
    count(*) OVER()::int AS total,
    (delivery_state ? 'inflight') AS uncertain,
    (error ILIKE '%доступ%' OR error ILIKE '%назначен%') AS access_issue,
    (SELECT jsonb_agg(jsonb_build_object('chat',d->>'chat','reply',d->>'reply','case_id',d->>'case_id'))
      FROM ${array('deliver')} d) AS targets,
    (SELECT jsonb_agg(jsonb_build_object('key',f->>'key','kind',f->>'kind','document_kind',f->>'document_kind',
        'chat',f->>'chat','id',f->>'id','receipts',
        (SELECT jsonb_agg(jsonb_build_object('chat',r->>'chat','id',r->>'id','reply',r->>'reply'))
          FROM ${array("f->'deliveries'")} r))) FROM ${array('file_msgs')} f) AS files
  FROM egrn_orders WHERE status='done' AND files_sent<=0 AND created_at>now()-interval '30 days'
  ORDER BY files_sent, updated_at DESC, id DESC LIMIT 5`;

const validId = value => /^[1-9][0-9]{0,18}$/.test(String(value));
const chat = value => String(value ?? '').toLowerCase();
const list = value => Array.isArray(value) ? value : [];
const time = value => new Date(value + 3 * 3600000).toISOString().slice(0,16)
  .replace(/^\d{4}-(\d\d)-(\d\d)T/, '$2.$1 ');

function deliveryLine(row) {
  const title = validId(row.id_statement) ? '№' + row.id_statement : 'Без номера';
  const state = row.uncertain ? 'проверьте чат до повтора' : row.files_sent === 0 ? 'в очереди'
    : row.access_issue ? 'проверить доступ' : 'повторы остановлены';
  const keys = [...new Set(list(row.delivery_manifest).filter(key => typeof key === 'string' && key))];
  const records = list(row.files).filter(Boolean);
  if (!keys.length) return title + ' · ' + state + '\nСостав комплекта не подтверждён';
  const targets = [{ chat: row.chat_id, reply: row.status_msg_id }, ...list(row.targets)];
  if (row.ordered_by && chat(row.ordered_by) !== chat(row.chat_id)) targets.push({ chat: row.ordered_by });
  const groups = new Map();
  for (const target of targets) {
    const id = chat(target?.chat);
    if (!/^(?:-?[1-9]\d*|@[a-z][a-z0-9_]{4,31})$/.test(id)) continue;
    if (!groups.has(id)) groups.set(id, new Set());
    groups.get(id).add(validId(target.reply) ? String(target.reply) : '');
  }
  const lines = [];
  for (const [id, replies] of groups) {
    const role = id[0] === '-' || id[0] === '@' ? 'группа' : id === chat(row.ordered_by) ? 'заказчик'
      : targets.some(t => chat(t?.chat) === id && validId(t?.case_id)) ? 'юрист' : 'лично';
    let expected = 0, confirmed = 0;
    for (const key of keys) {
      const file = records.find(f => (f.key || f.chat + ':' + f.id) === key);
      if (file?.document_kind === 'xml' && chat(file.chat) !== id) continue;
      expected++;
      if (!file) continue;
      const matches = r => chat(r?.chat) === id && validId(r?.id);
      const receipts = list(file.receipts).filter(matches);
      // Large files use a separate receipt per reply destination.
      if (file.kind === 'link' ? [...replies].every(reply => receipts.some(r => String(r.reply || '') === reply))
        : matches(file) || receipts.length) confirmed++;
    }
    if (expected) lines.push(role + ' ' + confirmed + '/' + expected);
  }
  return title + ' · ' + state + '\n' + (lines.slice(0, 5).join(' · ') || 'Нет данных о получателях')
    + (lines.length > 5 ? ' · ещё ' + (lines.length - 5) : '');
}

function cycle(job) {
  const last = job?.success != null ? time(job.success) : '';
  if (job?.state === 'ok' && last) return last;
  const status = { late: 'нет свежего запуска', error: 'ошибка', running: 'идёт проверка', starting: 'первый запуск впереди' };
  return (status[job?.state] || 'нет данных') + (last ? ' · последний успех ' + last : '');
}

function formatStatus({ now, runtime, queues, deliveries, enabled }) {
  const lines = ['<b>Состояние системы</b> · ' + time(now) + ' мск', '',
    '<b>Службы</b>', 'База данных · отвечает',
    'Проверка напоминаний · ' + cycle(runtime?.reminders),
    'Проверка ЕГРН · ' + (enabled ? cycle(runtime?.egrn) : 'не настроена'),
    'Ваш Mac · ' + (runtime?.mac != null ? 'данные выданы ' + time(runtime.mac) : 'после запуска запросов не было'),
    '', '<b>Ожидают подтверждения</b>'];
  if (queues) lines.push('Напоминания · ' + queues.manual + ' вручную, ' + queues.decisions + ' по решениям',
    'Передачи · юристу ' + queues.handoffs + ' / в группу ' + queues.notices);
  else lines.push('Состояние очередей недоступно');
  lines.push('', '<b>ЕГРН за 30 дней</b>');
  if (queues) lines.push('Готовятся · ' + queues.processing + '   Требуют сверки · ' + queues.unresolved);
  if (!deliveries) lines.push('Не удалось проверить квитанции');
  else {
    const count = deliveries[0]?.total || 0;
    lines.push('Готовы без полной доставки · ' + count);
    for (const row of deliveries) lines.push('', deliveryLine(row));
    if (count > deliveries.length) lines.push('И ещё ' + (count - deliveries.length) + ' в очереди');
    if (count) lines.push('', 'Цифры показывают подтверждённые файлы из комплекта. Проверьте получателя и чат перед повтором.');
  }
  return lines.join('\n');
}

async function showStatus(ctx, { pool, monitor, env = process.env, now = Date.now }) {
  const id = String(ctx.from?.id);
  const admin = () => validId(id) && String(env.ADMIN_TG_IDS || '').split(/[\s,;]+/).includes(id);
  if (ctx.chat?.type !== 'private' || String(ctx.chat.id) !== id || !admin()) return;
  const allowed = async () => (await pool.query('SELECT 1 FROM staff WHERE tg_id=$1 AND approved IS TRUE',[id])).rows.length === 1;
  let text;
  try {
    if (!await allowed()) return;
    const at = now(), local = new Date(at + 3 * 3600000);
    const date = local.toISOString().slice(0,10);
    const [queues, deliveries] = await Promise.allSettled([
      pool.query(QUEUES, [date, local.getUTCHours() >= 9 && isWorkday(local)]),
      pool.query(DELIVERIES),
    ]);
    if (!await allowed() || !admin()) return;
    text = formatStatus({ now: at, runtime: monitor?.snapshot(id),
      queues: queues.value?.rows[0], deliveries: deliveries.value?.rows,
      enabled: !!(env.EGRN_TOKEN && env.EGRN_DECLARANT_ID) });
  } catch (_) {
    text = 'Не удалось проверить состояние системы. Повторите /system позже.';
  }
  return ctx.reply(text, { parse_mode: 'HTML', protect_content: true });
}

module.exports = { showStatus, deliveryLine, formatStatus };
