'use strict';

const content = require('./checklist-share-content');

function reader(url, version) {
  const main = document.querySelector('main'), status = document.getElementById('sync');
  const refresh = document.getElementById('refresh');
  try { window.Telegram?.WebApp?.ready(); window.Telegram?.WebApp?.expand(); } catch (_) {}
  let pending, stopped = false;
  function updated() {
    status.textContent = 'Обновлено в ' + new Date().toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});
  }
  async function check() {
    if (pending || stopped || document.hidden) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    pending = controller;
    refresh.disabled = true;
    try {
      const response = await fetch(url, { method:'POST', cache:'no-store', signal:controller.signal,
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({refresh:true, version}) });
      if (pending !== controller) return;
      if ([401,403,404].includes(response.status)) {
        main.replaceChildren();
        status.textContent = response.status === 401 ? 'Откройте приглашение заново в Telegram.' :
          'Доступ к чек-листу закрыт. Попросите коллегу открыть его заново.';
        stopped = true;
        refresh.hidden = true;
        return;
      }
      const result = await response.json();
      if (pending !== controller) return;
      if (!response.ok || !result?.ok || typeof result.version !== 'string') throw Error();
      if (result.version !== version) {
        if (typeof result.html !== 'string') throw Error();
        const open = new Map(Array.from(main.querySelectorAll('details'), d => [d.dataset.section,d.open]));
        // Only the escaped checklist fragment from the same authorized view.
        main.innerHTML = result.html;
        main.querySelectorAll('details').forEach(d => {
          if (open.has(d.dataset.section)) d.open = open.get(d.dataset.section);
        });
        version = result.version;
      }
      main.hidden = false;
      updated();
    } catch (_) {
      if (pending !== controller) return;
      main.replaceChildren(); version = '';
      status.textContent = 'Не удалось проверить доступ. Повторите обновление.';
    } finally {
      clearTimeout(timeout);
      if (pending === controller) { pending = null; refresh.disabled = false; }
    }
  }
  function hide() {
    main.hidden = true;
    pending?.abort();
    pending = null;
  }
  updated();
  refresh.onclick = check;
  document.addEventListener('visibilitychange', () => document.hidden ? hide() : check());
  window.addEventListener('pagehide', hide);
  window.addEventListener('pageshow', event => { if (event.persisted) check(); });
  window.addEventListener('focus', check);
  setInterval(check, 25000);
}

module.exports = function page(id, grant, version, html) {
  const url = '/checklist/view?case_id=' + id + '&shared=' + grant;
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
    <meta name="referrer" content="no-referrer"><title>Чек-лист · Только просмотр</title>
    <script async src="https://telegram.org/js/telegram-web-app.js"></script>
    <script>${require('./auth').clientScript()}</script>
    <style>
    *{box-sizing:border-box}html{color-scheme:light dark;background:#f4f5f8;color:#161719}
    body{margin:0 auto;width:min(100%,740px);padding:0 16px env(safe-area-inset-bottom);font:16px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
    header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 0 6px}
    header b{font-size:14px}#sync{font-size:13px;color:#61646e}
    button{min-height:44px;background:transparent;color:#065ebd;border:none;font:inherit;font-size:15px;cursor:pointer}
    @media(prefers-color-scheme:dark){html{background:#101012;color:#f5f5f7}#sync{color:#b1b2bb}button{color:#85baff}}
    ${content.css}</style></head><body>
    <header><div><b>Только просмотр</b><div role="status" id="sync"></div></div>
    <button id="refresh" type="button">Обновить</button></header>
    <main>${html}</main><script>(${reader.toString()})(${JSON.stringify(url)},${JSON.stringify(version)});</script></body></html>`;
};
