'use strict';

const icon = '<svg aria-hidden="true" width="22" height="20" viewBox="0 0 48 42" fill="none"><path fill="#107ce0" d="M1 7a4 4 0 014-4h13l5 5h20a4 4 0 014 4v22H1z"/><rect x="3" y="12" width="42" height="22" rx="3" fill="white"/><rect x="1" y="14" width="46" height="25" rx="4" fill="url(#folderSky)"/><defs><linearGradient id="folderSky" x2="0" y2="1"><stop stop-color="#87d9ff"/><stop offset="1" stop-color="#168aee"/></linearGradient></defs></svg>';
const button = '<button type="button" id="folderBtn" aria-haspopup="dialog">' + icon + 'Папка дела</button>';
const panel = `<dialog id="folderPanel" aria-labelledby="folderOrg">
  <div class="cf-header">
    <div class="cf-object"><span class="cf-icon" aria-hidden="true"></span><div><h2 id="folderOrg">Папка дела</h2><p id="folderAddress"></p></div></div>
    <div class="cf-actions" id="folderTools"></div>
    <button id="folderClose" type="button" aria-label="Закрыть папку">×</button>
  </div>
  <div id="folderBody"></div>
  <div class="cf-footer"><span id="folderStatus" aria-live="polite" role="status"></span>
    <button id="folderRefresh" type="button">Обновить</button></div>
</dialog>`;

const css = `
#folderBtn{font:600 15px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;border:0;border-radius:14px;background:#eaf3ff;color:#075ebb;display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:8px 14px;cursor:pointer;margin:0 0 14px}
#folderPanel{--cf-blue:#0865d7;--cf-text:#182434;--cf-muted:#536985;--cf-sub:#f6f9fd;--cf-line:#dfe8f3;--cf-well:#ebf3ff;--cf-pale:#fff;--cf-green:#12764c;--cf-red:#b53028;--cf-amber:#955100;
 box-sizing:border-box;color-scheme:light;position:fixed;inset:0;max-width:none;max-height:92vh;max-height:92dvh;width:min(1070px,96vw);margin:auto;padding:0;overflow:hidden;border:1px solid #fff9;border-radius:26px;
 background:var(--cf-pale);color:var(--cf-text);font:15px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;box-shadow:0 24px 80px #12284936;overflow-wrap:anywhere;letter-spacing:normal;text-align:left}
#folderPanel[open]{display:flex;flex-direction:column}
#folderPanel::backdrop{background:#152c484d;backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}
#folderPanel *{box-sizing:border-box;min-width:0;margin:0}
#folderPanel [hidden]{display:none!important}
#folderPanel :is(h2,h3,h4){line-height:1.2;font-weight:700;letter-spacing:-.03em;color:inherit}
#folderPanel h2{font-size:clamp(21px,2.4vw,30px)}
#folderPanel h3{font-size:20px}
#folderPanel h4{font-size:16px}
#folderPanel :is(small,.cf-hint,#folderAddress,#folderStatus){font-size:13px;font-weight:400;color:var(--cf-muted);line-height:1.4}
#folderPanel :is(button,input,textarea,select){font:inherit;color:inherit;border:0;background:none;margin:0;min-height:44px;max-width:100%;padding:10px 12px;border-radius:12px}
#folderPanel button{display:inline-flex;align-items:center;justify-content:center;gap:8px;color:var(--cf-blue);line-height:1.25;font-size:14px;font-weight:600;cursor:pointer;white-space:normal}
#folderPanel :is(button,summary):hover{background:var(--cf-well)}
#folderPanel button:active{opacity:.7}
#folderPanel :disabled{opacity:.55;cursor:default}
#folderPanel :is(button,input,textarea,select,summary):focus-visible,#folderBtn:focus-visible{outline:2px solid #2886ec;outline-offset:-2px}
#folderPanel .cf-heading,#folderPanel .cf-header,#folderPanel .cf-footer,#folderPanel .cf-object,#folderPanel .cf-actions,#folderPanel .cf-row{display:flex;align-items:center;gap:12px}
#folderPanel .cf-header,#folderPanel .cf-footer{flex:none;padding:17px 26px;justify-content:space-between;border-bottom:1px solid var(--cf-line)}
#folderPanel .cf-header{position:relative;padding-right:60px}
#folderPanel .cf-object{gap:17px}
#folderPanel .cf-object>div{max-height:16vh;overflow:auto}
#folderPanel #folderAddress{margin-top:5px}
#folderPanel .cf-icon{display:inline-block;width:45px;height:31px;flex:none;border-radius:5px;background:linear-gradient(#8edbff,#168aee);box-shadow:inset 0 3px #fff,0 -4px #107ce0;position:relative;margin:7px 0 0}
#folderPanel .cf-icon:before{content:'';position:absolute;top:-8px;width:19px;height:5px;left:1px;background:#107ce0;border-radius:4px 5px 0 0}
#folderPanel #folderClose{position:absolute;right:9px;top:14px;width:44px;font-size:25px;font-weight:400;color:var(--cf-muted)}
#folderPanel .cf-actions{gap:6px;flex-wrap:wrap}
#folderPanel #folderTools{flex:none}
#folderPanel .cf-footer{border-top:1px solid var(--cf-line);border-bottom:0;padding:5px 18px 5px 26px}
#folderPanel #folderStatus{overflow:auto;max-height:12vh}
#folderPanel #folderRefresh{flex:none}
#folderPanel #folderBody{overflow:auto;overscroll-behavior:contain}
#folderPanel .cf-split{display:grid;grid-template-columns:1.06fr 1fr}
#folderPanel .cf-pane{display:flex;flex-direction:column;gap:14px;padding:24px 30px}
#folderPanel .cf-split>.cf-pane+ .cf-pane{background:var(--cf-sub);border-left:1px solid var(--cf-line)}
#folderPanel .cf-heading{justify-content:space-between;flex-wrap:wrap}
#folderPanel .cf-list{overflow:auto;max-height:50vh;overscroll-behavior:contain}
#folderPanel .cf-slot{justify-content:flex-start;text-align:left;width:100%;padding:12px;gap:13px;color:var(--cf-text);font-size:15px}
#folderPanel .cf-slot[aria-pressed=true]{background:var(--cf-well);color:var(--cf-blue)}
#folderPanel .cf-slot:after{content:'';flex:none;width:6px;height:6px;border:solid #7992b1;border-width:1.5px 1.5px 0 0;transform:rotate(45deg);margin:0 3px 0 auto}
#folderPanel .cf-mark{display:grid;place-items:center;flex:none;width:20px;height:20px;border-radius:50%;border:1.5px dashed var(--cf-muted);font-size:12px;font-weight:700}
#folderPanel .cf-slot .cf-filled{background:var(--cf-green);color:#fff;border:0}
#folderPanel .cf-slot .cf-wait{border:1.5px solid var(--cf-amber);color:var(--cf-amber)}
#folderPanel .cf-stack{display:flex;flex-direction:column;gap:4px;flex:1}
#folderPanel .cf-padded{padding:10px 0}
#folderPanel .cf-row{border-top:1px solid var(--cf-line);padding:10px 0;justify-content:space-between}
#folderPanel .cf-row button{flex:none}
#folderPanel .cf-tint{background:var(--cf-well)}
#folderPanel .cf-primary{color:white;background:#0967d9;padding:12px 16px}
#folderPanel .cf-primary:hover{background:#045ac5}
#folderPanel .cf-bad,#folderPanel #folderStatus.cf-bad{color:var(--cf-red)}
#folderPanel small.cf-good{color:var(--cf-green)}
#folderPanel :is(p,small).cf-warning{color:var(--cf-amber)}
#folderPanel .cf-multiline{white-space:pre-wrap}
#folderPanel .cf-input{display:flex;flex-direction:column;gap:6px;font-size:14px;font-weight:600}
#folderPanel :is(input:not([type=checkbox],[type=radio]),select,textarea){font-size:16px;font-weight:400;width:100%;background:var(--cf-pale);border:1px solid #cbd9ee;text-align:left}
#folderPanel textarea{resize:vertical;min-height:86px}
#folderPanel .cf-check{display:flex;gap:10px;align-items:center;min-height:44px;cursor:pointer;padding:7px 0}
#folderPanel .cf-check input{flex:none;appearance:auto;width:19px;height:19px;min-height:0;accent-color:var(--cf-blue);padding:0}
#folderPanel .cf-drop{display:flex;flex-direction:column;gap:8px;padding:14px;border:1px dashed #b4cbe9;border-radius:16px;background:var(--cf-pale)}
#folderPanel .cf-drop.cf-over{border-color:var(--cf-blue);background:var(--cf-well)}
#folderPanel .cf-drop .cf-actions>*{flex:1}
#folderPanel .cf-drop .cf-actions .cf-tint{flex:1.15}
#folderPanel summary{cursor:pointer;min-height:38px;line-height:1.4;font-weight:600;padding:8px 0;color:var(--cf-blue)}
#folderPanel .cf-scroll{max-height:31vh;overflow:auto}
#folderPanel .cf-alone{max-width:760px;margin:auto}
#folderPanel #folderTools:empty{display:none}
@media(max-width:780px){
 #folderPanel{width:calc(100vw - 16px);border-radius:20px;max-height:96vh;max-height:96dvh}
 #folderPanel .cf-header{flex-direction:column;align-items:stretch;gap:9px;padding:16px 16px 12px}
 #folderPanel .cf-object{padding-right:29px;gap:12px}
 #folderPanel .cf-icon{width:34px;height:23px}
 #folderPanel #folderClose{right:3px;top:6px}
 #folderPanel .cf-split{display:block}
 #folderPanel .cf-pane{padding:18px 16px;gap:12px}
 #folderPanel .cf-split>.cf-pane+.cf-pane{border:0;border-top:1px solid var(--cf-line)}
 #folderPanel .cf-list{max-height:29vh}
 #folderPanel .cf-slot{padding:10px 6px;gap:9px}
 #folderPanel .cf-footer{padding:4px 6px 4px 16px}
 #folderPanel #folderTools button{flex:1 1 auto;padding:8px;font-size:13px}
 #folderPanel .cf-heading h3{font-size:18px}
}
@media(max-height:500px){
 #folderPanel{max-height:98dvh}
 #folderPanel .cf-header{padding-block:5px;gap:2px}
 #folderPanel .cf-object h2{font-size:16px}
 #folderPanel #folderAddress,#folderPanel .cf-icon{display:none}
 #folderPanel #folderClose{top:0}
}
@media print{#folderPanel,#folderBtn{display:none!important}}
`;

// Serialized into both the authenticated editor and the dedicated Telegram viewer.
function client(caseId, token, beforeOpen) {
  const by = id => document.getElementById(id);
  const panel = by('folderPanel'), body = by('folderBody'), tools = by('folderTools');
  const status = by('folderStatus'), refresh = by('folderRefresh'), close = by('folderClose');
  const states = {assigned:'Поручено',ordered:'Заказано',review:'На проверке',returned:'На доработке',accepted:'Принято',superseded:'Прежняя версия'};
  const roles = {manager:'Менеджер',lawyer:'Юрист',auditor:'Аудитор'};
  const mac = document.documentElement.dataset.workspace === 'mac';
  let data, current = 'other', screen = 'files', busy = false, sequence = 0, polling = false;
  let queue = [], selection, live = false, recipient = '', draft = {}, stopped = false;
  function make(tag, label, cls, id) {
    const n = document.createElement(tag);
    if (label != null) n.textContent = label;
    if (cls) n.className = cls;
    if (id) n.id = id;
    return n;
  }
  function box(cls,...children) {
    const n = make('div','',cls);
    n.append(...children);
    return n;
  }
  const hint = text => make('p',text,'cf-hint');
  const stack = (...children) => box('cf-stack',...children);
  function button(id, title, handle, cls) {
    const b = make('button',title,cls,id);
    b.type = 'button';
    b.onclick = () => { if (!busy) handle(); };
    return b;
  }
  function field(tag, id, label, options, value, change) {
    const el = make(tag,'','',id);
    if (tag === 'select') {
      el.add(new Option('Выберите сотрудника',''));
      for (const p of options) el.add(new Option(p.name+' · '+roles[p.role]+' · '+p.id,p.id));
    } else Object.assign(el,options);
    el.value = value || '';
    el.oninput = el.onchange = () => change(el.value);
    const group = make('label',label,'cf-input');
    group.append(el);
    return group;
  }
  function message(text, error) {
    status.textContent = text;
    status.classList.toggle('cf-bad', !!error);
  }
  function lock(value) {
    busy = close.disabled = refresh.disabled = body.inert = tools.inert = value;
    panel.setAttribute('aria-busy',String(value));
  }
  function clear() {
    sequence++; data = null; queue = []; selection = null; draft = {}; refresh.disabled = false;
    current = 'other'; screen = 'files'; recipient = ''; live = false;
    body.replaceChildren(); tools.replaceChildren();
    by('folderOrg').textContent = 'Папка дела'; by('folderAddress').textContent = '';
    delete panel.dataset.mode;
    message('');
  }
  async function request(action, args = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), action==='send' ? 120000 : 50000);
    try {
      const response = await fetch('/api/checklist/request',{method:'POST',cache:'no-store',
        headers:{'Content-Type':'application/json'},signal:controller.signal,
        body:JSON.stringify({case_id:Number(caseId),token:token || null,action:'folder_'+action,...args})});
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok) {
        const denied = [401,403,404].includes(response.status);
        throw Object.assign(new Error(result?.error || (denied ? 'Доступ к папке закрыт.' : 'Не удалось получить подтверждение. Обновите папку.')),{denied});
      }
      return result;
    } catch (e) {
      if (e.name==='AbortError' || e instanceof TypeError) throw Error('Нет ответа сервера. Обновите папку и проверьте результат.');
      throw e;
    } finally { clearTimeout(timer); }
  }
  function problem(error) {
    if (error.denied) { clear(); stopped = true; }
    message(error.message || 'Не удалось обновить папку.',true);
  }
  async function load(quiet = false) {
    if (busy || (quiet && (polling || stopped || document.hidden || !data)) || !panel.open) return;
    const generation = ++sequence;
    polling = true;
    if (!quiet) { refresh.disabled = true; message('Обновляю папку…'); }
    try {
      const result = await request('list');
      if (generation !== sequence) return;
      stopped = false;
      const changed = JSON.stringify(result) !== JSON.stringify(data);
      data = result;
      if (changed) render(true);
      if (!quiet || changed || status.classList.contains('cf-bad')) message(help());
    } catch (e) { if (generation===sequence) problem(e); }
    finally { polling = false; if (generation===sequence) refresh.disabled = false; }
  }
  function help() {
    if (data.mode === 'task') return 'Файлы получает юрист для проверки.';
    if (data.mode === 'reader') return data.live ? 'Общая папка · только просмотр' : 'Выбранные версии · только просмотр';
    return 'Принятие файла не меняет отметки в чек-листе.';
  }
  async function perform(work, progress) {
    if (busy || !data) return;
    ++sequence;
    lock(true); message(progress || 'Сохраняю…');
    let note, error;
    try { note = await work(); }
    catch (e) { error = e; }
    if (error?.denied) { problem(error); lock(false); return; }
    try {
      data = await request('list');
      render(true);
      message(error?.message || note || help(), !!error || !!note?.includes('не подтвердил'));
    } catch (e) {
      if (!e.denied && data) render(true);
      problem(e);
    } finally { lock(false); }
  }
  const notified = (answer, good) => answer.notified === false
    ? 'Изменения сохранены. Telegram не подтвердил уведомление.' : good;
  function action(id, title, name, args, success, cls = '') {
    return button(id,title,() => perform(async () => notified(await request(name,args),success)),cls);
  }
  const resend = target => {
    const b = action('', 'Повторить приглашение','resend',{id:target.id},'Приглашение отправлено.');
    b.dataset.resend = target.id;
    return b;
  };
  function send(file) {
    return perform(async () => {
      await request('send',file ? {file:file.id} : {zip:true});
      return 'Отправлено вам в личный чат с ботом.';
    },'Отправляю в Telegram…');
  }
  const size = n => n < 1024 ? n+' Б' : n < 1048576 ? Math.ceil(n/1024)+' КБ' : (n/1048576).toFixed(1).replace('.',',')+' МБ';
  const date = s => String(s || '').slice(0,10).split('-').reverse().join('.');
  const path = f => [f.path,f.name].filter(Boolean).join('/');
  const person = id => data.people.find(p => p.id===id)?.name || 'ID '+id;
  const accepted = () => data.files.filter(f => f.state==='accepted');
  const active = slot => data.tasks.find(t => t.slot===slot && t.state!=='accepted');
  const label = slot => data.slots.find(s => s.key===slot)?.label || 'Документы';
  function fileInfo(f) {
    return stack(make('strong',path(f)),hint(['Версия '+f.version,size(f.bytes),f.author,date(f.created_at)].filter(Boolean).join(' · ')));
  }
  function fileLine(f) {
    const info = fileInfo(f);
    if (data.mode!=='reader') info.append(make('small',states[f.state],f.state==='accepted'?'cf-good':'cf-warning'));
    if (f.comment) info.append(make('p',f.comment,'cf-multiline'));
    const b = button('','Скачать',() => send(f));
    b.dataset.send = f.id; b.setAttribute('aria-label','Скачать в Telegram · '+f.name);
    return box('cf-row',info,b);
  }
  function slots() {
    const title = data.mode==='reader' ? (data.live?'Общая папка':'Выбранные версии') : 'Документы по чек-листу';
    const list = box('cf-list');
    const pane = box('cf-pane',box('cf-heading',make('h3',title),hint('Файлов · '+accepted().length)),list);
    const sorted = data.slots.slice().sort((a,b) => Number(b.key==='other')-Number(a.key==='other'));
    for (const slot of sorted) {
      const task = active(slot.key), files = accepted().filter(f => f.slot===slot.key);
      if (data.mode==='reader' && !files.length) continue;
      const info = task ? [states[task.state],person(task.recipient),'до '+date(task.due)].join(' · ') :
        files.length===1 ? files[0].name : files.length ? 'Принято файлов · '+files.length : 'Нет документов';
      const b = button('','',() => {
        if (current!==slot.key && queue.length) { message('Сначала загрузите выбранные файлы или очистите выбор.',true); return; }
        if (current!==slot.key) draft = {};
        current = slot.key; screen = 'files'; render(true);
        if (window.innerWidth<=780) {
          const detail = by('folderDetail');
          // Keep the list heading intact when just a few pixels of padding overflow.
          const overflow = body.scrollHeight-body.clientHeight;
          body.scrollTop = overflow < 56 ? 0 : detail.getBoundingClientRect().top-body.getBoundingClientRect().top+body.scrollTop;
        }
      },'cf-slot');
      b.dataset.slot = slot.key;
      b.setAttribute('aria-pressed',String(slot.key===current));
      b.append(make('span',task?'…':files.length?'✓':'','cf-mark '+(task?'cf-wait':files.length?'cf-filled':'')),
        stack(make('span',slot.label),make('small',info,task?'cf-warning':files.length?'cf-good':'')));
      list.append(b);
    }
    pane.append(hint(data.mode==='owner' ? 'В папку попадут только отправленные файлы. Оригиналы на устройстве останутся без изменений.' :
      data.live ? 'Здесь появятся все новые и обновлённые файлы после принятия юристом.' : 'Доступны только версии, которыми с вами поделились.'));
    return pane;
  }
  function assign(view) {
    const managers = data.people.filter(p => p.role==='manager');
    view.append(make('h4','Новое поручение'));
    if (!managers.length) view.append(hint('Нет доступных менеджеров.'));
    else view.append(field('select','folderManager','Менеджер',managers,draft.manager,v => draft.manager=v),
      field('input','folderDue','Срок',{type:'date'},draft.due,v => draft.due=v),
      field('textarea','folderTitle','Что нужно получить',{maxLength:300,placeholder:'Укажите документ и требования к нему'},draft.title,v => draft.title=v),
      button('folderAssign','Поручить менеджеру',() => {
        const recipient = by('folderManager').value, title = by('folderTitle').value.trim(), due = by('folderDue').value;
        if (!recipient || !title || !due) { message('Выберите менеджера, укажите поручение и срок.',true); return; }
        perform(async () => {
          const result = await request('assign',{recipient,slot:current,title,due});
          screen = 'files'; draft = {};
          return notified(result,'Поручение отправлено менеджеру.');
        });
      },'cf-primary'));
    view.append(button('folderAssignBack','Назад к документам',() => { screen='files'; render(); }));
  }
  function taskDetails(view,task) {
    view.append(stack(hint([states[task.state],data.mode==='owner' ? person(task.recipient) : '', 'до '+date(task.due)].filter(Boolean).join(' · ')),
      make('h4',task.title,'cf-multiline')));
    if (task.comment) view.append(make('p',task.comment,'cf-multiline cf-warning'));
    if (data.mode==='task') {
      if (task.state==='assigned' || task.state==='returned')
        view.append(action('folderOrdered','Отметить «Заказано»','ordered',{},'Юрист увидит статус «Заказано».','cf-tint'));
      return;
    }
    if (task.state==='review') {
      const files = data.files.filter(f => f.task_id===task.id && f.state==='review').map(f => f.id);
      function review(accept) {
        const comment = by('folderComment').value.trim();
        if (!accept && !comment) { message('Укажите, что нужно доработать.',true); by('folderComment').focus(); return; }
        perform(async () => {
          const result = await request('review',{id:task.id,files,accept,comment});
          draft.comment = '';
          return notified(result,accept ? 'Файлы приняты.' : 'Отправлено на доработку.');
        });
      }
      view.append(field('textarea','folderComment','Комментарий к проверке',{maxLength:1000,placeholder:'При возврате укажите, что нужно доработать'},draft.comment,v=>draft.comment=v),
        box('cf-actions',button('folderAccept','Принять · '+files.length,()=>review(true),'cf-primary'),
          button('folderReturn','На доработку',()=>review(false),'cf-tint')));
    }
    if (!task.notified) view.append(hint('Telegram не подтвердил доставку приглашения.'));
    view.append(box('cf-actions',resend(task),action('folderCancel','Отменить поручение','cancel',{id:task.id},'Поручение отменено. Доступ закрыт.','cf-bad')));
  }
  function choose(items, slot) {
    if (!data || busy || current!==slot || !panel.open) return;
    let skipped=0;
    for (const {file,path:dir} of items) {
      if ([...dir.split('/'),file.name].some(s => s.startsWith('.') || s.startsWith('~$') || s==='__MACOSX') ||
          !/\.(pdf|docx?|xlsx?|zip|txt|xml|sig|p7s|sgn|jpe?g|png|gif|webp|heic|heif|avif|tiff?|bmp|mp4|mov|m4v|webm)$/i.test(file.name)) {
        skipped++; continue;
      }
      if (!file.size || file.size>12*1024*1024 || queue.length>=1000) { skipped++; continue; }
      queue.push({file,path:dir,name:file.name});
    }
    render(true);
    message(skipped ? 'Пропущено файлов · '+skipped+'. Проверьте формат и размер. Скрытые и служебные файлы исключены.' : 'Проверьте выбор перед отправкой.',!!skipped);
  }
  async function drop(e) {
    e.preventDefault();
    // Refreshes can finish before the OS enumerates a directory. Only the
    // current selection can receive its files, never a reopened panel.
    const slot = current, selectionQueue = queue;
    const entries = Array.from(e.dataTransfer.items || [],i=>i.webkitGetAsEntry?.()).filter(Boolean);
    const items = [];
    async function walk(entry,path,skipRoot=false) {
      if (items.length>=1000 || path.split('/').length>16) throw Error('Выберите меньшую папку.');
      if (entry.isFile) {
        const file = await new Promise((ok,fail)=>entry.file(ok,fail));
        items.push({file,path});
      } else if (entry.isDirectory && !entry.name.startsWith('.')) {
        // Match webkitdirectory for a single dropped folder. For several
        // roots retain their names so equal filenames stay separate.
        const dir = skipRoot ? path : [path,entry.name].filter(Boolean).join('/');
        const reader = entry.createReader();
        while (true) {
          const batch = await new Promise((ok,fail)=>reader.readEntries(ok,fail));
          if (!batch.length) break;
          for (const child of batch) await walk(child,dir);
        }
      }
    }
    try {
      if (entries.length) for (const entry of entries) await walk(entry,'',entries.length===1);
      else for (const file of e.dataTransfer.files) items.push({file,path:''});
      if (selectionQueue===queue) choose(items,slot);
    } catch { if (selectionQueue===queue && slot===current) message('Не удалось прочитать папку. Выберите файлы по отдельности.',true); }
  }
  async function uploadFile(item) {
    const base64 = await new Promise((ok,fail) => {
      const reader = new FileReader();
      reader.onload = () => ok(reader.result.split(',')[1]);
      reader.onerror = reader.onabort = () => fail(Error('Выберите файл заново.'));
      reader.readAsDataURL(item.file);
    });
    const details = {slot:current,name:item.name,path:item.path,mime:item.file.type || ''};
    const limit = 2800000;
    if (!mac || base64.length<=limit) return request('upload',{...details,base64});
    const uploadId = crypto.randomUUID(), parts = Math.ceil(base64.length/limit);
    let response;
    for (let index=0; index<parts; index++) {
      response = await request('upload',{...details,uploadId,index,parts,base64:base64.slice(index*limit,(index+1)*limit)});
      if (!!response.partial !== (index<parts-1)) throw Error('Не удалось собрать файл. Загрузите его заново.');
    }
    return response;
  }
  async function uploadAll() {
    const total = queue.length;
    let done=0, duplicate=0, unconfirmed=false;
    while (queue.length) {
      const item = queue[0];
      message('Загружаю '+(done+1)+' из '+total+' · '+item.name);
      try {
        const result = await uploadFile(item);
        if (result.duplicate) duplicate++;
        if (result.notified===false) unconfirmed=true;
        queue.shift(); done++;
      } catch (e) {
        if (e.denied) throw e;
        throw Error('Загружено '+done+' из '+total+'. '+item.name+' — '+e.message);
      }
    }
    return 'Добавлено файлов · '+(done-duplicate)+(duplicate?' · Уже в папке · '+duplicate:'')+
      (unconfirmed ? '. Telegram не подтвердил уведомление.' : data.mode==='task' ? '. Передано на проверку.' : '');
  }
  function uploader() {
    const zone=box('cf-drop');
    const actions=box('cf-actions');
    function picker(id,title,dir) {
      const file = make('input','','',id);
      file.type='file'; file.multiple=true; file.hidden=true;
      file.setAttribute('aria-label',title);
      if (dir) file.setAttribute('webkitdirectory','');
      file.onchange = () => choose(Array.from(file.files,f => ({file:f,
        path:dir ? (f.webkitRelativePath || '').split('/').slice(1,-1).join('/') : ''})),current);
      actions.append(file,button('',title,()=>file.click(),dir?'':'cf-tint'));
    }
    picker('folderFiles','Выбрать файлы',false);
    picker('folderDirectory','Выбрать папку',true);
    zone.append(actions,hint((mac?'Или перетащите их сюда. ':'')+'До 12 МБ на файл. До 100 МБ на дело с учётом версий.'));
    zone.ondragover = e => { e.preventDefault(); zone.classList.add('cf-over'); };
    zone.ondragleave = () => zone.classList.remove('cf-over');
    zone.ondrop = e => {zone.classList.remove('cf-over'); drop(e);};
    if (queue.length) {
      const chosen = box('cf-scroll');
      queue.forEach((f,i)=>{
        const remove=button('','×',()=>{queue.splice(i,1);render(true);});
        remove.setAttribute('aria-label','Убрать '+path(f));
        chosen.append(box('cf-row',stack(make('strong',path(f)),hint(size(f.file.size))),remove));
      });
      const who = data.mode==='task' ? 'Файлы будут отправлены юристу на проверку.' :
        data.shares.some(s=>s.live) ? 'Файлы сразу увидят все коллеги с доступом к общей папке.' : 'Файлы будут добавлены в дело.';
      zone.append(chosen,hint(who+' Оригиналы останутся на устройстве.'),
        button('folderUpload',(data.mode==='task'?'На проверку':'Загрузить')+' · '+queue.length,()=>perform(uploadAll),'cf-primary'),
        button('folderClear','Очистить выбор',()=>{queue=[];render(true);message(help());}));
    }
    return zone;
  }
  function documents() {
    const detail = box('cf-pane');
    detail.id = 'folderDetail';
    const owner = data.mode==='owner', reader = data.mode==='reader';
    if (reader && !data.files.length) { detail.append(make('h3','Пока нет документов')); return detail; }
    detail.append(make('h3',label(current)));
    const task = owner ? active(current) : data.tasks[0];
    if (screen==='assign' && !task) { assign(detail); return detail; }
    const files = data.files.filter(f=>f.slot===current);
    const older = files.filter(f=>f.state==='superseded' || f.state==='returned');
    for (const f of files) if (!older.includes(f)) detail.append(fileLine(f));
    if (older.length) {
      const d = make('details');
      d.append(make('summary','Предыдущие версии · '+older.length),...older.map(fileLine));
      detail.append(d);
    }
    if (task) taskDetails(detail,task);
    else if (owner) detail.append(button('folderAssignOpen','Поручить менеджеру',()=>{screen='assign';render(true);},'cf-tint'));
    if (!reader && (owner || task?.state!=='accepted')) detail.append(uploader());
    if (owner) {
      for (const t of data.tasks.filter(t => t.state==='accepted' && t.slot===current)) {
        const d=make('details');
        d.append(make('summary','Выполнено · '+person(t.recipient)),make('p',t.title),
          action('','Закрыть доступ к поручению','cancel',{id:t.id},'Доступ к поручению закрыт. Файлы остались в папке.','cf-bad'));
        detail.append(d);
      }
    }
    if (reader || files.length) detail.append(hint('Скачать — получить файл в личном чате с ботом.'));
    return detail;
  }
  function sharing() {
    const form = box('cf-pane',make('h3','Открыть доступ'));
    const access = box('cf-pane',make('h3','У кого есть доступ'));
    const files = accepted();
    if (!selection) selection = new Set(files.map(f=>f.id));
    const who = field('select','folderRecipient','Коллега',data.people,recipient,v=>{recipient=v;update();});
    form.append(who);
    const choices=box('cf-scroll');
    function option(id,name,detail,value) {
      const radio=make('input','','',id);
      radio.type='radio'; radio.name='folderShareKind'; radio.checked=live===value;
      radio.onchange=()=>{live=value;update();};
      const l=make('label','','cf-check');
      l.append(radio,stack(make('strong',name),hint(detail)));
      form.append(l);
    }
    option('folderSnapshot','Выбранные версии','Только отмеченные файлы. Новые версии не откроются.',false);
    option('folderLive','Общая папка','Все принятые файлы, включая новые и обновлённые.',true);
    if (!files.length) choices.append(hint('В папке ещё нет принятых файлов.'));
    for (const f of files) {
      const check=make('input');
      check.type='checkbox'; check.dataset.fileSelect=f.id; check.checked=selection.has(f.id);
      check.onchange=()=>{if (check.checked) selection.add(f.id); else selection.delete(f.id); update();};
      const row=make('label','','cf-check');
      row.append(check,stack(make('strong',path(f)),hint(label(f.slot)+' · Версия '+f.version)));
      choices.append(row);
    }
    const toggle = button('folderSelectAll','',() => {
      const all = files.every(f=>selection.has(f.id));
      selection = new Set(all ? [] : files.map(f=>f.id));
      for (const input of choices.querySelectorAll('input')) input.checked=!all;
      update();
    });
    const count = hint('');
    const bulk = box('cf-heading',count,toggle);
    const warning=hint('');
    const grant=button('folderShare','',()=>{
      const expected=data.shares.find(s=>s.recipient===recipient)?.id || null;
      const ids=live?[]:files.filter(f=>selection.has(f.id)).map(f=>f.id);
      perform(async ()=>{
        const answer=await request('share',{recipient,live,files:ids,expected});
        recipient=''; live=false; selection=null;
        return notified(answer,'Доступ открыт. Бот отправил приглашение в Telegram.');
      });
    },'cf-primary');
    function update() {
      choices.hidden=live;
      bulk.hidden=live || !files.length;
      const n = files.filter(f=>selection.has(f.id)).length;
      count.textContent='Выбрано '+n+' из '+files.length;
      toggle.textContent=n===files.length?'Снять выделение':'Выбрать всё';
      const replace=data.shares.some(s=>s.recipient===recipient);
      warning.textContent=replace?'Новые условия заменят прежний доступ коллеги.':'Коллега сможет просматривать и скачивать только эти документы.';
      grant.textContent=replace?'Заменить доступ':'Открыть доступ';
      grant.disabled=!who.querySelector('select').value || !live && !files.some(f=>selection.has(f.id));
    }
    form.append(bulk,choices,warning,grant);
    if (queue.length) form.append(hint('Выбранные на устройстве файлы ещё не загружены и не входят в этот список.'));
    update();
    if (!data.shares.length) access.append(hint('Вы ещё не делились папкой.'));
    for (const s of data.shares) {
      const row = stack(make('strong',person(s.recipient)),hint(s.live?'Общая папка · включая обновления':'Выбранных версий · '+s.files.length));
      if (!s.live) {
        const d=make('details');
        d.append(make('summary','Состав'));
        for (const id of s.files) {
          const f=data.files.find(file=>file.id===id);
          if (f) d.append(hint(label(f.slot)+' · '+path(f)+' · Версия '+f.version));
        }
        row.append(d);
      }
      if (!s.notified) row.append(make('small','Доставка приглашения не подтверждена.','cf-warning'));
      const revoke=action('','Отозвать доступ','revoke',{id:s.id},'Доступ отозван.','cf-bad');
      revoke.dataset.revoke=s.id;
      row.append(box('cf-actions',resend(s),revoke)); access.append(row);
    }
    return box('cf-split',form,access);
  }
  function render(preserve = false) {
    const offset=body.scrollTop, listOffset=body.querySelector('.cf-list')?.scrollTop || 0;
    const focused = document.activeElement;
    const start=focused?.selectionStart, end=focused?.selectionEnd;
    body.replaceChildren(); tools.replaceChildren();
    by('folderOrg').textContent=data.org;
    by('folderAddress').textContent=data.address || '';
    panel.dataset.mode=data.mode;
    if (screen==='share') {
      tools.append(button('folderBack','‹ К документам',()=>{screen='files'; render(); message(help());},'cf-tint'));
      body.append(sharing());
    } else {
      if (data.mode==='owner') tools.append(button('folderShareOpen','Поделиться папкой',()=>{
        screen='share'; selection=null; recipient=''; live=false; render(); message('Просмотр документов не открывает доступ к чек-листу.');
      },'cf-tint'));
      if (data.mode!=='task' && accepted().length) tools.append(button('folderZip','Скачать ZIP',()=>send()));
      if (data.mode==='task') {
        current=data.tasks[0]?.slot;
        const view=documents(); view.classList.add('cf-alone'); body.append(view);
      } else {
        if (data.mode==='reader' && !data.files.some(f=>f.slot===current)) current=data.files[0]?.slot;
        body.append(box('cf-split',slots(),documents()));
      }
    }
    if (preserve) {
      const list=body.querySelector('.cf-list');
      if (list) list.scrollTop=listOffset;
      if (focused?.id && !focused.isConnected) {
        const target = by(focused.id);
        target?.focus({preventScroll:true});
        if (start!=null && target?.setSelectionRange) target.setSelectionRange(start,end);
      }
    }
    body.scrollTop=preserve ? offset : 0;
  }
  async function open() {
    if (busy || panel.open) return;
    clear(); panel.showModal();
    if (beforeOpen) {
      lock(true); message('Проверяю сохранение чек-листа…');
      try { if (await beforeOpen()===false) throw Error('Сначала сохраните чек-лист.'); }
      catch (e) { lock(false); message(e.message || 'Сначала сохраните чек-лист.',true); stopped=true; refresh.disabled=true; return; }
      lock(false);
    }
    await load();
  }
  refresh.onclick=()=>load();
  panel.oncancel=e=>{if (busy || token) e.preventDefault();};
  panel.onclose=()=>{if (!busy) clear();};
  close.onclick=()=>{if (!busy) panel.close();};
  const poll=()=>load(true);
  document.addEventListener('visibilitychange',()=>{
    if (token) body.style.visibility=document.hidden?'hidden':'';
    if (!document.hidden) poll();
  });
  window.addEventListener('focus',poll);
  setInterval(poll,25000);
  if (token) {
    close.hidden=true;
    try {window.Telegram?.WebApp?.ready(); window.Telegram?.WebApp?.expand();} catch {}
    open();
  } else by('folderBtn').onclick=open;
}

module.exports={css,button,panel,client};
