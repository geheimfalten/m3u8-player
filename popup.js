const $ = (id) => document.getElementById(id);
const query = Number(new URLSearchParams(location.search).get('tab'));
const tabId = query || (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
const ask = (type, data = {}) => chrome.runtime.sendMessage({ type, tabId, ...data });

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function notice(text) {
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

function row(s) {
  const url = new URL(s.url);
  const el = element('div', 'stream');
  const name = element('div', 'name', url.hostname);
  name.title = s.url;
  const facts = [
    s.heights.length ? `bis ${s.heights[0]}p` : '',
    s.live === true ? 'Live' : '',
    s.drm ? 'DRM-geschützt, läuft nur im Original-Player' : '',
    s.active ? 'läuft im Direktplayer' : '',
  ].filter(Boolean);
  el.append(name, element('div', 'meta', facts.join(' · ') || url.pathname.split('/').pop()));
  if (s.drm) return el;

  const buttons = element('div', 'buttons');
  const add = (label, main, action) => {
    const b = element('button', main ? 'main' : '', label);
    b.onclick = async () => {
      b.disabled = true;
      const error = await action();
      await refresh();
      if (error) notice(error);
    };
    buttons.append(b);
  };
  if (s.active) add('Zurück zum Original', false, () => ask('popup:restore', { url: s.url }));
  else add('Hier abspielen', true, () => ask('popup:play', { url: s.url, where: 'page' }));
  add('Neuer Tab', false, () => ask('popup:play', { url: s.url, where: 'tab' }));
  el.append(buttons);
  return el;
}

async function refresh() {
  const state = await ask('popup:get');
  if (!state) return;
  $('list').replaceChildren(...(state.streams.length
    ? state.streams.map(row)
    : [element('p', '', 'Noch kein M3U8-Stream erkannt. Starte das Video auf der Seite.')]));
  $('auto').checked = state.auto;
  $('site').checked = state.siteOn;
  $('site').disabled = !state.auto;
  $('host').textContent = state.host;
  $('siteRow').hidden = !state.host;
  notice(state.notice);
}

$('auto').onchange = (e) => ask('popup:set', { auto: e.target.checked }).then(refresh);
$('site').onchange = (e) => ask('popup:set', { siteOn: e.target.checked }).then(refresh);
chrome.storage.session.onChanged.addListener(refresh);
await refresh();
