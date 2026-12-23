'use strict';

const button = `<button type="button" class="pbtn" id="shareBtn" aria-haspopup="dialog">
  <svg width="17" height="19" viewBox="0 0 20 22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8H4a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-2M10 14V2M6 6l4-4 4 4"/></svg>Поделиться</button>`;

const panel = `<dialog id="sharePanel" aria-labelledby="shareTitle">
  <div class="share-heading"><h2 id="shareTitle">Доступ к чек-листу</h2>
    <button type="button" id="shareClose" aria-label="Закрыть" autofocus>×</button></div>
  <div id="shareCase"></div>
  <p id="shareStatus" role="status" aria-live="polite"></p>
  <input id="shareQuery" type="search" aria-label="Поиск коллеги" placeholder="Имя или @username" hidden>
  <div id="sharePeople"></div>
</dialog>`;

const css = `
#shareBtn{display:inline-flex;align-items:center;gap:6px;color:var(--accent);padding-inline:13px}
#shareBtn:active,#sharePanel button:active{opacity:.64}
@media(max-width:425px){#shareBtn svg{display:none}#shareBtn,#printBtn{padding-inline:11px}}
@media(max-width:365px){.dock:has(#shareBtn){gap:5px;padding-left:12px}#shareBtn,#printBtn{padding-inline:8px;font-size:13px}}
#sharePanel{color:var(--ink);background:#fcfcfe;border:1px solid var(--edge);margin:auto;width:min(440px,calc(100% - 24px));max-width:100%;
  max-height:85vh;max-height:85dvh;border-radius:26px;padding:14px 20px 20px;box-shadow:0 20px 70px #15243b40;overflow-wrap:anywhere;overscroll-behavior:contain}
#sharePanel[open]{display:flex;flex-direction:column}
#sharePanel::backdrop{background:#07122657;backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px)}
[data-theme=dark] #sharePanel{background:#1b2232}
#sharePanel [hidden]{display:none!important}
#sharePanel h2{font-size:1.2rem;line-height:1.2;letter-spacing:-.02em}
#sharePanel .share-heading{display:flex;align-items:center;justify-content:space-between;gap:8px}
#sharePanel button,#sharePanel input{font:inherit;color:inherit;background:none;border:0;min-height:44px}
#sharePanel button{cursor:pointer;line-height:1.25}
#sharePanel button:disabled{opacity:.55;cursor:progress}
#sharePanel #shareClose{width:44px;flex:none;margin-right:-10px;color:var(--ink2);font-size:25px}
#shareCase{font-weight:600;line-height:1.35;max-height:4.1em;overflow:auto;flex-shrink:0}
#shareStatus{font-size:.91rem;line-height:1.38;color:var(--ink2);margin:7px 0 13px}
#shareStatus.error{color:var(--bad)}
#sharePanel #shareQuery{border-radius:13px;background:var(--well);padding:0 12px;flex:none;width:100%;margin-bottom:6px;font-size:16px}
#sharePeople{overflow:auto;min-height:48px;overscroll-behavior:contain}
#sharePanel .colleague{width:100%;display:flex;align-items:center;gap:12px;text-align:left;padding:13px 0;border-bottom:1px solid var(--hair)}
#sharePanel .colleague:last-child{border-bottom:0}
#sharePanel .colleague:after{content:'';flex:none;transform:rotate(45deg);border:solid var(--ink2);border-width:1.6px 1.6px 0 0;width:7px;height:7px;margin:0 5px 0 auto}
#sharePanel .colleague:hover{color:var(--accent)}
#sharePanel .identity{min-width:0;display:grid;gap:3px}
#sharePanel .identity strong{font-size:1rem;font-weight:600;letter-spacing:-.01em}
#sharePanel small{color:var(--ink2);font-size:.85rem}
#sharePanel .granted{color:var(--accent)}
#sharePanel .share-action{margin-top:10px;width:100%;font-weight:600;padding:11px 8px;border-radius:15px;background:var(--well);color:var(--ink)}
#sharePanel .primary{background:#1264dd;color:#fff}
#sharePanel .revoke{color:var(--bad)}
#sharePanel .back{background:none;color:var(--accent);margin-top:4px}
#sharePanel button:focus-visible,#shareQuery:focus-visible{outline:2px solid var(--accent);outline-offset:-2px;border-radius:12px}
@media(max-height:460px){#sharePanel{max-height:98dvh;padding-block:4px 8px}#shareCase{max-height:1.4em}#shareStatus{margin:2px 0 7px}}
@media print{#sharePanel{display:none!important}}
`;

function client(caseId, saveLatest, request) {
  const panel = document.getElementById('sharePanel'), open = document.getElementById('shareBtn');
  const list = document.getElementById('sharePeople'), search = document.getElementById('shareQuery');
  const status = document.getElementById('shareStatus'), close = document.getElementById('shareClose');
  const roles = {lawyer:'Юрист', manager:'Менеджер', auditor:'Аудитор'};
  let people = [], busy = false, generation = 0;
  function element(tag, label, cls) {
    const node = document.createElement(tag);
    if (label) node.textContent = label;
    if (cls) node.className = cls;
    return node;
  }
  function message(text, error = false) {
    status.textContent = text;
    status.className = error ? 'error' : '';
  }
  function action(label, cls, click) {
    const button = element('button', label, 'share-action ' + cls);
    button.type = 'button';
    button.onclick = click;
    list.append(button);
    return button;
  }
  function identity(person) {
    const block = element('span', '', 'identity');
    block.append(element('strong', person.name), element('small', roles[person.role] + ' · ' +
      (person.username ? '@' + person.username.replace(/^@/,'') : 'ID ' + person.id)));
    return block;
  }
  async function send(action, person) {
    const data = {action, case_id:caseId};
    if (person) Object.assign(data,{recipient:person.id, expectedShare:person.share});
    return request('/api/checklist/request', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify(data)}, async response => {
        const result = await response.json();
        if (!response.ok || !result?.ok) throw new Error(result?.error || 'Обновите список коллег.');
        return result;
      });
  }
  function renderList() {
    list.replaceChildren();
    const q = search.value.toLowerCase().trim().replace(/^@/,'');
    for (const person of people) {
      if (![person.name, person.username, person.id].some(name => String(name || '').toLowerCase().includes(q))) continue;
      const row = element('button','','colleague'), info = identity(person);
      if (person.share) info.append(element('small',person.notified ? 'Есть доступ' : 'Доступ открыт · проверьте доставку','granted'));
      row.type = 'button';
      row.append(info);
      row.onclick = () => select(person);
      list.append(row);
    }
    if (!list.childElementCount) list.append(element('p', q ? 'Никого не нашли. Проверьте имя.' : 'Нет других сотрудников с подтверждённым доступом.'));
  }
  function select(person, feedback, error) {
    search.hidden = true;
    list.replaceChildren(identity(person));
    message(feedback || (person.share ? 'Доступ открыт. Кнопка в Telegram показывает актуальные ответы.' :
      'Коллега увидит все сохранённые ответы, прежние отметки, комментарии и активные напоминания. Доступ можно отозвать.'), error);
    const sendButton = action(person.share ? 'Отправить кнопку ещё раз' : 'Отправить в Telegram',
      person.share && person.notified ? '' : 'primary', () => change(person, person.share ? 'share_resend' : 'share_grant'));
    if (person.share) action('Отозвать доступ','revoke', () => change(person, 'share_revoke'));
    const back = action('К списку коллег','back', () => showPeople());
    (feedback ? back : sendButton).focus({preventScroll:true});
  }
  function showPeople(feedback) {
    message(feedback || 'Выберите коллегу. Бот отправит в личные сообщения кнопку для просмотра. Права на редактирование не изменятся.');
    search.hidden = people.length < 6;
    people.sort((a,b) => Number(!!b.share)-Number(!!a.share) || a.name.localeCompare(b.name,'ru'));
    renderList();
    list.scrollTop = 0;
  }
  function failed(error) {
    search.hidden = true;
    list.replaceChildren();
    message(error?.name === 'Error' ? error.message : 'Не удалось подтвердить действие. Проверьте список коллег.', true);
    action('Обновить список','primary', load);
  }
  async function load() {
    const current = ++generation;
    list.replaceChildren();
    search.hidden = true; search.value = '';
    message('Загружаю список коллег…');
    try {
      const result = await send('share_list');
      if (current !== generation || !panel.open) return;
      people = result.people;
      showPeople();
    } catch (error) { if (current === generation && panel.open) failed(error); }
  }
  async function change(person, action) {
    if (busy) return;
    busy = close.disabled = true;
    list.querySelectorAll('button').forEach(button => button.disabled = true);
    try {
      if (action !== 'share_revoke') {
        message('Проверяю сохранение ответов…');
        await saveLatest();
      }
      message(action === 'share_revoke' ? 'Закрываю доступ…' : 'Отправляю приглашение…');
      const result = await send(action, person);
      if (action === 'share_revoke') {
        person.share = null; person.notified = false;
        showPeople('Доступ отозван. Прежняя кнопка больше не откроет чек-лист.');
      } else {
        person.share = result.share; person.notified = result.notified;
        select(person, result.notified ? 'Доступ открыт. Бот отправил кнопку в Telegram.' :
          'Доступ открыт, но Telegram не подтвердил доставку. Попросите коллегу нажать /start в боте и отправьте кнопку ещё раз.', !result.notified);
      }
    } catch (error) { failed(error); }
    finally { busy = close.disabled = false; }
  }
  open.onclick = () => {
    if (busy || panel.open) return;
    document.getElementById('shareCase').textContent = document.querySelector('.top h1').textContent;
    panel.showModal();
    load();
  };
  search.oninput = renderList;
  close.onclick = () => panel.close();
  panel.oncancel = event => { if (busy) event.preventDefault(); };
  panel.onclose = () => { ++generation; people = []; list.replaceChildren(); search.value = ''; };
}

module.exports = { button, panel, css, client };
