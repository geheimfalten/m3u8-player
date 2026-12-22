// Hintergrunddienst: erkennt M3U8-Abrufe, merkt sich die nötigen Header und
// entscheidet, wo der eigene Player eingesetzt wird.

import { cleanUrl, isChildOf, location, looksLikePlaylist, parsePlaylist } from './playlist.js';

// chrome-extension://… oder in Firefox moz-extension://…
const SELF = chrome.runtime.getURL('').replace(/\/$/, '');
const FIREFOX = SELF.startsWith('moz-extension:');
const PROBE_RULE = 1;
const MAX_FAILURES = 2;
const HELLO_TIMEOUT = 10000;

// Bewusst eng gefasst: Ein Filter auf alle Adressen würde den Hintergrunddienst
// bei jedem Videosegment aufwecken.
const FILTER = {
  urls: ['*://*/*m3u8*', '*://*/*manifest*', '*://*/*playlist*', '*://*/*master*', '*://*/*/hls/*', '*://*/*.txt*'],
  types: ['xmlhttprequest', 'media', 'other'],
};

const DEFAULTS = {
  auto: true,
  // Seiten mit eigenem, eng verzahntem Player oder vielen Videos im Feed.
  off: ['youtube.com', 'twitch.tv', 'x.com', 'twitter.com', 'reddit.com', 'facebook.com', 'instagram.com', 'tiktok.com'],
};

// ---------------------------------------------------------------- Zustand ---

// Überlebt das Schlafenlegen des Dienstes, aber nicht den Browser-Neustart.
let S = { tabs: {}, sessions: {}, nextRule: 100 };
const ready = chrome.storage.session.get('S').then((r) => { if (r.S) S = r.S; });
const save = () => chrome.storage.session.set({ S });
const settings = () => chrome.storage.local.get(DEFAULTS);

function tabState(tabId) {
  return (S.tabs[tabId] ??= { streams: [], failed: [], failures: 0, autoOff: false, notice: '', resume: null });
}

/** Führt Aufgaben mit gleichem Schlüssel nacheinander aus. */
const chains = new Map();
function enqueue(key, task) {
  const next = (chains.get(key) ?? ready).then(task).catch((e) => console.warn(key, e));
  chains.set(key, next);
  next.then(() => { if (chains.get(key) === next) chains.delete(key); });
  return next;
}

const send = (tabId, frameId, msg) => chrome.tabs.sendMessage(tabId, msg, { frameId }).catch(() => null);

// --------------------------------------------------------------- Erkennung ---

const isOwn = (d) => d.initiator === SELF || Boolean(d.originUrl?.startsWith(`${SELF}/`));

const pending = new Map(); // requestId -> erster Abruf mit den Original-Headern

chrome.webRequest.onBeforeSendHeaders.addListener(
  (d) => {
    // Bei Weiterleitungen zählt der erste Abruf, denn den stellt auch der Player.
    if (d.tabId < 0 || isOwn(d) || pending.has(d.requestId)) return;
    const header = (name) => d.requestHeaders.find((h) => h.name.toLowerCase() === name)?.value ?? null;
    pending.set(d.requestId, {
      url: d.url,
      referer: header('referer'),
      origin: header('origin'),
      cookies: header('cookie') !== null,
    });
  },
  FILTER,
  // Nur Chromium versteckt Referer und Origin hinter „extraHeaders“.
  FIREFOX ? ['requestHeaders'] : ['requestHeaders', 'extraHeaders'],
);

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    if (d.statusCode >= 300 && d.statusCode < 400 && d.statusCode !== 304) return;
    const hit = pending.get(d.requestId);
    pending.delete(d.requestId);
    if (!hit || d.statusCode >= 400) return;
    const type = d.responseHeaders?.find((h) => h.name.toLowerCase() === 'content-type')?.value;
    if (!looksLikePlaylist(d.url, type) && !looksLikePlaylist(hit.url, type)) return;
    Object.assign(hit, { url: cleanUrl(hit.url), frameId: d.frameId });
    enqueue(`tab${d.tabId}`, () => onPlaylist(d.tabId, hit));
  },
  FILTER,
  ['responseHeaders'],
);

chrome.webRequest.onErrorOccurred.addListener((d) => pending.delete(d.requestId), FILTER);

async function onPlaylist(tabId, hit) {
  const st = tabState(tabId);
  if (st.streams.some((s) => s.kind === 'master' && s.url !== hit.url && isChildOf(hit.url, s))) return;

  let stream = st.streams.find((s) => s.url === hit.url);
  if (stream) {
    Object.assign(stream, hit, { seen: Date.now() });
  } else {
    const info = await probe(hit);
    if (!info) return;
    if (info.kind === 'media') {
      // Manche Server vergeben pro Abruf neue Unteradressen. Kurz nach einem
      // Master aus demselben Frame ist eine Media-Playlist daher dessen Kind.
      const child = st.streams.some((s) => s.kind === 'master' && s.frameId === hit.frameId
        && (Date.now() - s.seen < 20000 || sessionFor(tabId, s.url)));
      if (child) return;
      // Gleicher Pfad, neues Token: derselbe Stream mit frischer Adresse.
      stream = st.streams.find((s) => s.kind === 'media' && s.frameId === hit.frameId && location(s.url) === location(hit.url));
      if (stream && sessionFor(tabId, stream.url)) return;
    }
    if (stream) {
      Object.assign(stream, hit, info, { seen: Date.now() });
    } else {
      stream = { ...hit, ...info, seen: Date.now() };
      st.streams.unshift(stream);
      st.streams.length = Math.min(st.streams.length, 20);
    }
  }
  await save();
  updateBadge(tabId);
  autoReplace(tabId, stream.url);
}

/** Liest die Playlist einmal selbst, um Master, Live und DRM zu unterscheiden. */
function probe(hit) {
  return enqueue('probe', async () => {
    await setHeaderRule(PROBE_RULE, chrome.tabs.TAB_ID_NONE, hit);
    try {
      const r = await fetch(hit.url, {
        credentials: hit.cookies ? 'include' : 'omit',
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return parsePlaylist(await r.text(), r.url);
    } catch (e) {
      console.info('Playlist nicht lesbar', e.message);
      return { kind: 'unknown', live: null, drm: false, heights: [], children: [] };
    }
  });
}

/**
 * Viele Stream-Server prüfen Referer und Origin. Die Regel gilt nur für Abrufe
 * dieser Erweiterung in genau einem Tab, nie für die Website selbst.
 */
function setHeaderRule(id, tabId, { referer, origin }) {
  const header = (name, value) => (value ? { header: name, operation: 'set', value } : { header: name, operation: 'remove' });
  return chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: [{
      id,
      action: { type: 'modifyHeaders', requestHeaders: [header('referer', referer), header('origin', origin)] },
      condition: {
        initiatorDomains: [new URL(SELF).hostname],
        tabIds: [tabId],
        resourceTypes: ['xmlhttprequest', 'media', 'other'],
      },
    }],
  });
}

// ---------------------------------------------------------------- Ersetzen ---

const sessionsIn = (tabId) => Object.values(S.sessions).filter((s) => s.mode !== 'tab' && s.tabId === tabId);
const sessionFor = (tabId, url) => sessionsIn(tabId).find((s) => s.url === url);

export function hostMatches(host, list) {
  return list.some((h) => host === h || host.endsWith(`.${h}`));
}

async function hostOf(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  try { return new URL(tab.url).hostname; } catch { return ''; }
}

const queuedAuto = new Set();
function autoReplace(tabId, url) {
  const key = `${tabId} ${url}`;
  if (queuedAuto.has(key)) return;
  queuedAuto.add(key);
  enqueue(`replace${tabId}`, async () => {
    try {
      const st = tabState(tabId);
      const stream = st.streams.find((s) => s.url === url);
      const cfg = await settings();
      if (!cfg.auto || !stream || stream.drm || stream.kind === 'unknown') return;
      if (st.autoOff || st.failed.includes(location(url))) return;
      if (hostMatches(await hostOf(tabId), cfg.off)) return;
      await replaceInPage(tabId, stream, false);
    } finally {
      queuedAuto.delete(key);
    }
  });
}

/** Setzt den Player anstelle des Originals ein. Gibt '' oder einen Fehlertext zurück. */
async function replaceInPage(tabId, stream, manual) {
  const old = sessionFor(tabId, stream.url);
  if (old) {
    if (await send(tabId, old.frameId, { type: 'alive', token: old.token })) return '';
    await endSession(old);
  }

  const found = await send(tabId, stream.frameId, { type: 'locate', wait: manual ? 1500 : 10000 });
  if (!found) return 'Der Player dieser Seite ist nicht mehr da. Lade die Seite neu.';
  if (!found.video && !(manual && stream.frameId !== 0)) return 'Auf der Seite ist gerade kein Video sichtbar.';

  // So weit nach außen gehen, wie der Rahmen nur aus dem Player besteht:
  // Dann verschwindet der komplette Embed samt Skripten aus dem Speicher.
  let { fills, opaque } = found.video ? found : { ...found, fills: true };
  let current = stream.frameId;
  let host = null;
  while (current !== 0 && (fills || opaque)) {
    const nonce = crypto.randomUUID();
    const parent = (await chrome.webNavigation.getFrame({ tabId, frameId: current }))?.parentFrameId ?? -1;
    if (parent < 0) break;
    await send(tabId, current, { type: 'announce', nonce });
    const claim = await send(tabId, parent, { type: 'claim', nonce });
    if (!claim) break;
    host = { frameId: parent, nonce };
    ({ fills, opaque } = claim);
    current = parent;
  }
  if (opaque) return 'Die Seite schirmt den Player ab (Sandbox). Nutze „Neuer Tab“.';

  const session = await createSession(tabId, stream, host ? 'iframe' : 'overlay', {
    play: manual || found.state.play,
    muted: found.state.muted,
    volume: found.state.volume,
    time: found.state.time,
  });
  session.frameId = host ? host.frameId : stream.frameId;
  const mounted = await send(tabId, session.frameId, {
    type: 'mount',
    token: session.token,
    nonce: host?.nonce ?? null,
    url: `${SELF}/player.html#${session.token}`,
  });
  for (const token of mounted?.replaced ?? []) if (S.sessions[token]) await endSession(S.sessions[token]);
  if (!mounted) {
    await endSession(session);
    return 'Der Player ließ sich hier nicht einsetzen. Nutze „Neuer Tab“.';
  }
  const st = tabState(tabId);
  st.notice = '';
  await save();
  updateBadge(tabId);

  setTimeout(() => {
    if (S.sessions[session.token] && !S.sessions[session.token].hello) {
      onFailed(session, { played: false, reason: 'Die Seite blockiert eingebettete Player.' });
    }
  }, HELLO_TIMEOUT);
  return '';
}

async function createSession(tabId, stream, mode, start) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const session = {
    token: crypto.randomUUID(),
    mode,
    tabId,
    playerTabId: mode === 'tab' ? null : tabId,
    url: stream.url,
    referer: stream.referer,
    origin: stream.origin,
    cookies: stream.cookies,
    title: tab?.title || new URL(stream.url).hostname,
    start,
    rule: S.nextRule++,
    hello: false,
  };
  S.sessions[session.token] = session;
  await save();
  return session;
}

async function endSession(session) {
  delete S.sessions[session.token];
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [session.rule] });
  await save();
}

/** Das Original eines ausgetauschten Rahmens ist entladen: Eintrag ist hinfällig. */
function dropStream({ mode, tabId, url }) {
  const st = S.tabs[tabId];
  if (st && mode === 'iframe') st.streams = st.streams.filter((s) => s.url !== url);
}

/** Nimmt den eigenen Player heraus und holt das Original zurück. */
async function restore(session, resume) {
  await send(session.tabId, session.frameId, { type: 'restore', token: session.token, resume });
  await endSession(session);
  dropStream(session); // Der Rahmen lädt neu und meldet seinen Stream dann selbst.
  await save();
  updateBadge(session.tabId);
}

async function onFailed(session, { played, reason, time, duration }) {
  const st = tabState(session.tabId);
  if (played) {
    // Lief schon: meist ein abgelaufenes Token. Das Original holt ein neues,
    // danach übernimmt der eigene Player wieder an derselben Stelle.
    st.resume = duration ? { time, duration } : null;
  } else {
    st.failed.push(location(session.url));
    if (++st.failures >= MAX_FAILURES) st.autoOff = true;
  }
  st.notice = `Zurück zum Original: ${reason}`;
  await restore(session, { play: true, time });
}

async function openInTab(sourceTabId, stream, start) {
  await createSession(sourceTabId, stream, 'tab', start)
    .then((s) => chrome.tabs.create({ url: `${SELF}/player.html#${s.token}`, openerTabId: sourceTabId }));
}

function updateBadge(tabId) {
  const n = S.tabs[tabId]?.streams.length ?? 0;
  const active = sessionsIn(tabId).length > 0;
  Promise.all([
    chrome.action.setBadgeText({ tabId, text: active ? '▶' : n ? String(n) : '' }),
    chrome.action.setBadgeBackgroundColor({ tabId, color: active ? '#ffb224' : '#4b5663' }),
  ]).catch(() => { /* Tab ist schon zu */ });
}

// -------------------------------------------------------------- Nachrichten ---

const handlers = {
  async 'player:hello'({ token }, sender) {
    const s = S.sessions[token];
    if (!s) return null;
    s.playerTabId ??= sender.tab.id;
    if (s.playerTabId !== sender.tab.id) return null;
    s.hello = true;
    await setHeaderRule(s.rule, s.playerTabId, s);
    await save();
    const { url, cookies, title, mode, start } = s;
    return { url, cookies, title, mode, start, resume: S.tabs[s.tabId]?.resume ?? null };
  },

  async 'player:playing'({ token }) {
    const st = S.tabs[S.sessions[token]?.tabId];
    if (!st) return;
    st.failures = 0;
    st.resume = null;
    await save();
  },

  async 'player:failed'(msg, sender) {
    const s = S.sessions[msg.token];
    if (s?.mode === 'tab') return;
    if (s) await onFailed(s, msg);
    else await chrome.tabs.sendMessage(sender.tab.id, { type: 'restore', token: msg.token }).catch(() => {});
  },

  async 'player:restore'({ token, resume }) {
    const s = S.sessions[token];
    if (!s) return;
    tabState(s.tabId).autoOff = true; // Der Nutzer will hier das Original.
    await restore(s, resume);
  },

  // Umweg über den Hintergrunddienst: In Firefox darf ein eingebetteter Rahmen
  // der Erweiterung nicht selbst mit dem Tab sprechen.
  async 'player:ask'({ token, what }) {
    const s = S.sessions[token];
    if (s) await chrome.tabs.sendMessage(s.tabId, { type: what, token }).catch(() => {});
  },

  async 'player:popout'({ token, start }) {
    const s = S.sessions[token];
    if (s) await openInTab(s.tabId, s, start);
  },

  async 'content:gone'({ token }) {
    const s = S.sessions[token];
    if (!s) return;
    dropStream(s);
    await endSession(s);
    updateBadge(s.tabId);
  },

  async 'popup:get'({ tabId }) {
    const st = S.tabs[tabId];
    const cfg = await settings();
    const host = (await hostOf(tabId)).replace(/^www\./, '');
    return {
      host,
      auto: cfg.auto,
      siteOn: !hostMatches(host, cfg.off),
      notice: st?.notice ?? '',
      streams: (st?.streams ?? []).map((s) => ({
        url: s.url, kind: s.kind, live: s.live, drm: s.drm, heights: s.heights,
        active: Boolean(sessionFor(tabId, s.url)),
      })),
    };
  },

  async 'popup:play'({ tabId, url, where }) {
    const st = tabState(tabId);
    const stream = st.streams.find((s) => s.url === url);
    if (!stream) return 'Dieser Stream ist nicht mehr verfügbar.';
    if (where === 'tab') {
      const state = await send(tabId, stream.frameId, { type: 'pause' });
      chrome.runtime.sendMessage({ type: 'player:pause', tabId }).catch(() => {});
      await openInTab(tabId, stream, { play: true, muted: false, volume: null, time: state?.time ?? 0 });
      return '';
    }
    st.autoOff = false;
    return replaceInPage(tabId, stream, true);
  },

  async 'popup:restore'({ tabId, url }) {
    const s = sessionFor(tabId, url);
    if (!s) return;
    tabState(tabId).autoOff = true;
    await restore(s, { play: true });
  },

  async 'popup:set'({ tabId, auto, siteOn }) {
    const cfg = await settings();
    const host = (await hostOf(tabId)).replace(/^www\./, '');
    if (auto !== undefined) cfg.auto = auto;
    if (siteOn === true) cfg.off = cfg.off.filter((h) => !hostMatches(host, [h]));
    if (siteOn === false && host && !hostMatches(host, cfg.off)) cfg.off.push(host);
    await chrome.storage.local.set(cfg);

    if (cfg.auto && !hostMatches(host, cfg.off)) {
      const st = tabState(tabId);
      Object.assign(st, { autoOff: false, failures: 0, failed: [] });
      if (st.streams[0]) autoReplace(tabId, st.streams[0].url);
    } else {
      for (const s of sessionsIn(tabId)) await restore(s, { play: true });
    }
  },
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const handler = handlers[msg?.type];
  if (!handler) return false;
  // Inhaltsskripte dürfen nur ihre eigene Meldung schicken.
  if (!msg.type.startsWith('content:') && !sender.url?.startsWith(`${SELF}/`)) return false;
  ready.then(() => handler(msg, sender)).then((r) => reply(r ?? null), (e) => { console.warn(msg.type, e); reply(null); });
  return true;
});

// --------------------------------------------------------------- Aufräumen ---

async function forgetTab(tabId) {
  delete S.tabs[tabId];
  for (const s of Object.values(S.sessions)) {
    if (s.mode === 'tab' ? s.playerTabId === tabId : s.tabId === tabId) await endSession(s);
  }
  await save();
}

chrome.webNavigation.onCommitted.addListener(async (d) => {
  await ready;
  if (d.frameId === 0) {
    if (d.url.startsWith(SELF)) return; // Neuladen des Player-Tabs
    if (S.tabs[d.tabId] || Object.values(S.sessions).some((s) => s.tabId === d.tabId || s.playerTabId === d.tabId)) {
      await forgetTab(d.tabId);
    }
  } else if (S.tabs[d.tabId]) {
    const st = S.tabs[d.tabId];
    const kept = st.streams.filter((s) => s.frameId !== d.frameId || sessionFor(d.tabId, s.url));
    if (kept.length === st.streams.length) return;
    st.streams = kept;
    await save();
    updateBadge(d.tabId);
  }
});

// Seitenwechsel ohne Neuladen: neues Video, neue Chance.
chrome.webNavigation.onHistoryStateUpdated.addListener(async (d) => {
  await ready;
  const st = d.frameId === 0 && S.tabs[d.tabId];
  if (!st || !(st.autoOff || st.failures)) return;
  Object.assign(st, { autoOff: false, failures: 0, failed: [], notice: '' });
  await save();
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  await forgetTab(tabId);
});
