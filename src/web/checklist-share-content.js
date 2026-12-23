'use strict';

const { calendarRu } = require('../calendar-date');
const { isChecklistItemResolved } = require('../checklist-progress');

function text(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function escape(value) {
  return text(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function info(parts) {
  const line = parts.map(text).filter(Boolean).join(' · ');
  return line ? '<p class="cs-info">' + escape(line) + '</p>' : '';
}

function row(label, value, tone = '', extra = '') {
  return '<div class="cs-row"><span>' + escape(label) + '</span><strong class="' +
    (value ? tone : 'cs-empty') + '">' + escape(value || 'Не заполнено') + '</strong>' + extra + '</div>';
}

function section(key, title, counter, body, open = false) {
  return '<details data-section="' + key + '"' + (open ? ' open' : '') + '><summary><span>' +
    escape(title) + '</span><small>' + escape(counter) + '</small></summary>' + body + '</details>';
}

// Only project fields known to the template. The same JSON also holds unrelated
// handoff payloads, delivery receipts and internal editing metadata.
function answer(item, value) {
  const v = value || {};
  const history = info([v.by, v.at]);
  if (item.t === 'docs') {
    const marks = v.m || {};
    const other = text(v.other).trim();
    const missing = !!other || item.o.some(name => marks[name] === 'bad');
    const rows = item.o.map(name => {
      if (marks[name] === 'ok') return row(name, 'Есть', 'cs-good');
      if (marks[name] === 'bad') return row(name, 'Нет', 'cs-alert');
      return row(name);
    });
    if (other) rows.push(row('Ещё не хватает', other, 'cs-alert'));
    if (text(v.reqAt)) rows.push(row('Документы запросили', text(v.reqAt)));
    return {
      filled: missing || !!text(v.reqAt) || item.o.some(name => marks[name] === 'ok'),
      problem: missing,
      html: rows.join('') + history
    };
  }
  if (item.t === 'k' || item.t === 'flag') {
    const labels = item.t === 'k' ? { ok: 'Ок', bad: 'Проблема', na: 'Н/П' } : { yes: 'Есть', no: 'Нет' };
    const label = Object.hasOwn(labels, text(v.s)) ? labels[v.s] : '';
    const problem = v.s === 'bad' || v.s === 'yes';
    const comment = text(v.c);
    // The editor retains a comment when a problem is marked resolved.
    const note = comment.trim() ? '<p class="cs-note">' +
      (problem ? '' : '<small>Прежний комментарий</small>') + escape(comment) + '</p>' : '';
    return {
      filled: !!(label || note), problem,
      html: row(item.l, label, problem ? 'cs-alert' : v.s === 'na' ? 'cs-empty' : 'cs-good', note + history)
    };
  }
  let label = text(value);
  if (item.t === 'd' && label) label = calendarRu(label);
  if (item.t === 'term' && (v.from || v.to)) label = calendarRu(v.from) + ' — ' + calendarRu(v.to);
  if (item.t === 'sig') label = [text(v.by), text(v.at)].filter(Boolean).join(' · ');
  return { filled: !!label.trim(), html: row(item.l, label.trim() ? label : '') };
}

module.exports = function content(c, list, counts, reminders = []) {
  const data = c.data || {};
  const previous = [];
  function renderGroup(key, title, items) {
    const rows = [], old = [];
    let done = 0, problem = false;
    for (const item of items) {
      const current = !item.when || Object.entries(item.when).every(([name, expected]) => name === 'svc'
        ? c.service === expected : data[name] === expected || (data[name] === undefined && !item.strict));
      const value = data[item.id];
      const result = answer(item, value);
      if (!current) {
        if (result.filled) old.push(result.html);
        continue;
      }
      if (isChecklistItemResolved(item, value)) done++;
      if (result.problem) problem = true;
      rows.push(result.html);
    }
    if (old.length) previous.push('<h3>' + escape(title) + '</h3>' + old.join(''));
    if (!rows.length) return '';
    return section(key, title, done + '/' + rows.length, rows.join(''), key === 'passport' || problem);
  }

  const note = text(data._comment);
  const submitted = data._submittedOn && 'Подано ' + calendarRu(data._submittedOn);
  const stage = data._stage === 'Подано' && submitted ? submitted : data._stage || 'Сбор документов';
  return '<div class="cs-view"><h1>' + escape(c.org) + '</h1>' +
    (c.address ? '<p>' + escape(c.address) + '</p>' : '') +
    info([c.kind, c.service, c.region, c.lawyer_name && 'Юрист ' + text(c.lawyer_name)]) +
    '<div class="cs-state"><b>' + escape(stage) + '</b><span>Заполнено ' +
    escape(counts.done) + ' из ' + escape(counts.total) + '</span></div>' +
    info([data._stage !== 'Подано' && submitted,
      data._decisionDue && 'Решение до ' + calendarRu(data._decisionDue)]) +
    (note.trim() ? '<section><h2>Комментарий юриста</h2><p class="cs-note">' + escape(note) + '</p></section>' : '') +
    (reminders.length ? section('reminders', 'Напоминания', reminders.length, reminders.map(r =>
      '<div class="cs-rem"><p>' + escape(r.text) + '</p>' +
      info([r.deadline && 'Выполнить до ' + calendarRu(r.deadline), r.date && 'Напоминание на ' + calendarRu(r.date), r.by]) +
      '</div>').join('')) : '') +
    renderGroup('passport', 'Паспорт объекта', list.passport) +
    list.sections.map((s, index) => renderGroup('s' + index, s.t, s.i)).join('') +
    (previous.length ? section('previous', 'Прежние ответы', '',
      '<p class="cs-info">Эти пункты скрыты в текущем чек-листе и не входят в прогресс.</p>' + previous.join('')) : '') +
    '</div>';
};

module.exports.css = `
.cs-view {
  --cs-ink:#191a1e; --cs-muted:#60616a; --cs-line:#dedfe5; --cs-panel:#fff;
  --cs-good:#147040; --cs-alert:#b32921; --cs-focus:#06c;
  font:1rem/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
  color:var(--cs-ink); overflow-wrap:anywhere; padding:.75rem 0 2rem;
}
.cs-view :is(p,h1,h2,h3) { margin:0 }
.cs-view h1 { font-size:clamp(1.45rem,5vw,1.9rem); line-height:1.15; letter-spacing:-.025em; margin-bottom:.4rem }
.cs-view :is(h2,h3) { font-size:1rem; line-height:1.25; font-weight:600 }
.cs-view h3 { margin:1.25rem 0 .4rem }
.cs-view .cs-info,.cs-view small { font-size:.84rem; font-weight:400; color:var(--cs-muted); margin-top:.28rem }
.cs-view .cs-state { display:flex; flex-wrap:wrap; gap:.3rem 1rem; justify-content:space-between; margin-top:1rem }
.cs-view .cs-state span,.cs-view summary small { font-variant-numeric:tabular-nums; color:var(--cs-muted) }
.cs-view :is(details,section) { margin-top:.65rem; border:1px solid var(--cs-line); border-radius:1rem; padding:0 1rem; background:var(--cs-panel) }
.cs-view section { padding-block:1rem }
.cs-view summary { display:flex; align-items:center; gap:.75rem; min-height:3rem; padding:.8rem 1rem; margin:0 -1rem; border-radius:1rem; font-weight:600; line-height:1.25; cursor:pointer; list-style:none }
.cs-view summary::-webkit-details-marker { display:none }
.cs-view summary:focus-visible { outline:2px solid var(--cs-focus); outline-offset:2px }
.cs-view summary:active { background:color-mix(in srgb,var(--cs-ink) 6%,transparent) }
.cs-view summary small { margin:0 0 0 auto; white-space:nowrap }
.cs-view summary::after { content:""; flex:none; width:.4rem; height:.4rem; border:solid var(--cs-muted); border-width:0 2px 2px 0; transform:rotate(-45deg) }
.cs-view details[open] summary::after { transform:rotate(45deg) }
.cs-view .cs-row,.cs-view .cs-rem { border-top:1px solid var(--cs-line); padding:.75rem 0 }
.cs-view .cs-row { display:flex; flex-wrap:wrap; align-items:baseline; gap:.2rem .75rem; font-size:.95rem }
.cs-view .cs-row span { flex:1 1 11rem }
.cs-view strong { font-weight:600; max-width:100%; white-space:pre-wrap }
.cs-view .cs-row p { width:100% }
.cs-view .cs-alert { color:var(--cs-alert) }
.cs-view .cs-good { color:var(--cs-good) }
.cs-view .cs-empty { color:var(--cs-muted); font-weight:400 }
.cs-view .cs-note,.cs-view .cs-rem p { white-space:pre-wrap }
.cs-view .cs-note { margin-top:.4rem }
.cs-view .cs-note small { display:block }
.cs-view details > .cs-info:last-child { padding-bottom:.8rem }
@media(prefers-color-scheme:dark) {
  .cs-view { --cs-ink:#f5f5f7; --cs-muted:#b1b2bb; --cs-line:#3b3b40; --cs-panel:#1c1c1f;
    --cs-good:#60dc95; --cs-alert:#ff9187; --cs-focus:#79b9ff }
}
`;
