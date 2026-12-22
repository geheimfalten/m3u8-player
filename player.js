// Eigener Player. Läuft im Rahmen auf der Website oder in einem eigenen Tab.
const Hls = globalThis.Hls;
const $ = (id) => document.getElementById(id);
const video = $('video');
const token = location.hash.slice(1);
const post = (type, data = {}) => chrome.runtime.sendMessage({ type, token, ...data }).catch(() => null);

const START_TIMEOUT = 12000;
const STALL_TIMEOUT = 25000;
const DENIED_TIMEOUT = 4000;
const IDLE_AFTER = 2500;

let session = null;
let hls = null;
let live = false;
let played = false;
let soundPending = false; // stumm gestartet, der Ton soll aber noch an
let failed = false;
let startTimer = 0;
let stallTimer = 0;
let denied = false; // Der Server hat zuletzt mit 401/403/410 geantwortet.

// ---------------------------------------------------------------- Laden ---

async function init() {
  session = await post('player:hello');
  if (!session) return fail('Diese Player-Sitzung ist abgelaufen. Öffne den Stream erneut von der Website aus.');
  document.title = session.title;
  $('restore').hidden = $('popout').hidden = session.mode === 'tab';

  const { volume = 1 } = await chrome.storage.local.get('volume');
  video.volume = session.start.volume || volume || 1;
  video.muted = Boolean(session.start.muted);
  if (session.start.play) borrowGesture(); // sofort, denn ein Klick zählt nur 5 Sekunden
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: session.title });
  load(session.start.time || 0, session.start.play);
}

function load(time, play) {
  failed = false;
  $('message').hidden = true;
  $('spinner').hidden = false;
  clearInterval(drainTimer);
  clearTimeout(startTimer);
  startTimer = setTimeout(() => fail('Der Stream antwortet nicht.'), START_TIMEOUT);
  hls?.destroy();

  let networkRetries = 0;
  let mediaRetries = 0;
  hls = new Hls({
    // Als Datei statt Blob: Blob-Worker verbietet die Erweiterungs-CSP.
    workerPath: chrome.runtime.getURL('vendor/hls.worker.js'),
    autoStartLoad: false,
    startPosition: -1,
    // Nicht mehr Pixel laden und dekodieren, als der Player gerade zeigt.
    capLevelToPlayerSize: true,
    capLevelOnFPSDrop: true,
    // Kleine Puffer halten den Speicherbedarf auch nach Stunden niedrig.
    maxBufferLength: 30,
    maxMaxBufferLength: 90,
    maxBufferSize: 50 * 1000 * 1000,
    backBufferLength: 30,
    xhrSetup: (xhr) => { xhr.withCredentials = session.cookies; },
  });

  hls.on(Hls.Events.MANIFEST_PARSED, async () => {
    const current = hls;
    await preferEfficientCodecs(current).catch(() => {});
    if (current !== hls) return;
    fillQuality();
    current.startLoad(time > 0 ? time : -1);
    if (play) start();
    else $('big').hidden = false;
  });
  hls.on(Hls.Events.LEVEL_LOADED, (_e, { details }) => {
    if (live === details.live) return;
    live = details.live;
    render();
  });
  hls.on(Hls.Events.LEVELS_UPDATED, fillQuality);
  hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, fillAudio);
  hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, fillSubs);
  hls.on(Hls.Events.FRAG_BUFFERED, () => { networkRetries = 0; denied = false; });
  hls.on(Hls.Events.ERROR, (_e, data) => {
    if ([401, 403, 410].includes(data.response?.code)) {
      denied = true;
      if (stallTimer) watchStall();
    }
    if (!data.fatal) return;
    const manifest = /^(manifest|levelEmpty)/.test(data.details);
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR && !manifest && !denied && networkRetries < 3) {
      const current = hls;
      setTimeout(() => current === hls && current.startLoad(), 1000 * 2 ** networkRetries++);
    } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !manifest && mediaRetries < 2) {
      mediaRetries++;
      hls.recoverMediaError();
    } else {
      failWhenDrained(describe(data));
    }
  });
  fillAudio();
  fillSubs();
  hls.attachMedia(video);
  hls.loadSource(session.url);
}

function describe({ type, details, response }) {
  if (type === Hls.ErrorTypes.KEY_SYSTEM_ERROR) return 'Der Stream ist DRM-geschützt.';
  if (details === 'manifestIncompatibleCodecsError') return 'Brave kann das Videoformat nicht dekodieren.';
  if (response?.code === 401 || response?.code === 403) return 'Der Server lehnt den Abruf ab, der Link ist vermutlich abgelaufen.';
  if (type === Hls.ErrorTypes.NETWORK_ERROR) return 'Der Stream ist nicht erreichbar.';
  return 'Der Stream ließ sich nicht abspielen.';
}

/**
 * Gibt es dieselbe Auflösung in mehreren Codecs, bleibt nur die Variante, die
 * die Grafikkarte dekodiert. Auflösungen ohne Alternative bleiben erhalten.
 */
async function preferEfficientCodecs(h) {
  const family = (l) => (l.videoCodec || '').split('.')[0];
  if (new Set(h.levels.map(family)).size < 2) return;
  const efficient = await Promise.all(h.levels.map(async (l) => {
    if (!l.videoCodec || !l.width) return false;
    const info = await navigator.mediaCapabilities.decodingInfo({
      type: 'media-source',
      video: {
        contentType: `video/mp4; codecs="${l.videoCodec}"`,
        width: l.width, height: l.height, bitrate: l.bitrate || 1e6, framerate: l.frameRate || 30,
      },
    });
    return info.supported && info.powerEfficient;
  }));
  const levels = [...h.levels];
  for (let i = levels.length - 1; i >= 0; i--) {
    const better = levels.some((l, j) => efficient[j] && l.height === levels[i].height && family(l) !== family(levels[i]));
    if (!efficient[i] && better) h.removeLevel(i);
  }
}

/** Bittet die Website-Frames, einen gerade erfolgten Klick weiterzugeben. */
let gestureArrived = () => {};
async function borrowGesture() {
  if (session.mode === 'tab' || video.muted || navigator.userActivation.hasBeenActive) return;
  const arrived = new Promise((resolve) => { gestureArrived = resolve; });
  post('player:ask', { what: 'gesture' });
  await Promise.race([arrived, new Promise((resolve) => setTimeout(resolve, 200))]);
}

async function start() {
  await borrowGesture();
  try {
    await video.play();
  } catch (e) {
    if (e.name !== 'NotAllowedError') return;
    if (!video.muted) {
      // Kein frischer Klick da: stumm starten und den Ton einschalten, sobald
      // irgendwo auf der Seite geklickt oder getippt wird.
      video.muted = true;
      soundPending = true;
      if (session.mode !== 'tab') post('player:ask', { what: 'arm' });
      return start();
    }
    $('spinner').hidden = true;
    $('big').hidden = false;
    return;
  }
  $('unmute').hidden = !soundPending;
}

function unmute() {
  video.muted = false;
  if (!video.volume) video.volume = 1;
}

/** Sekunden, die ab der aktuellen Stelle schon geladen sind. */
function bufferedAhead() {
  const { buffered: b, currentTime: t } = video;
  for (let i = 0; i < b.length; i++) {
    if (b.start(i) <= t + 0.5 && b.end(i) > t) return b.end(i) - t;
  }
  return 0;
}

/**
 * hls.js wiederholt manche Fehler endlos, ohne sie als fatal zu melden. Steht
 * das Bild, zählt deshalb die Zeit; bei abgelehnten Abrufen hilft Warten nicht.
 */
function watchStall() {
  clearTimeout(stallTimer);
  stallTimer = setTimeout(() => {
    fail(denied ? 'Der Link zum Stream ist abgelaufen.' : 'Der Stream liefert keine Daten mehr.');
  }, denied ? DENIED_TIMEOUT : STALL_TIMEOUT);
}
function stopStallWatch() {
  clearTimeout(stallTimer);
  stallTimer = 0;
}

/** Was schon geladen ist, läuft noch zu Ende, erst dann wird umgeschaltet. */
let drainTimer = 0;
function failWhenDrained(reason) {
  clearInterval(drainTimer);
  if (bufferedAhead() < 1.5) return fail(reason);
  drainTimer = setInterval(() => { if (bufferedAhead() < 1.5) fail(reason); }, 500);
}

function fail(reason) {
  if (failed) return;
  failed = true;
  clearTimeout(startTimer);
  clearInterval(drainTimer);
  stopStallWatch();
  const { currentTime: time, duration } = video;
  hls?.destroy();
  hls = null;
  $('spinner').hidden = $('big').hidden = true;
  $('message').firstElementChild.textContent = reason;
  $('message').hidden = false;
  $('retry').hidden = !session;
  // Im eingebetteten Betrieb holt der Hintergrunddienst jetzt das Original zurück.
  post('player:failed', { reason, played, time, duration: Number.isFinite(duration) && !live ? duration : 0 });
}

// ------------------------------------------------------------ Bedienung ---

let idleTimer = 0;
const isIdle = () => document.body.classList.contains('idle');

function wake() {
  if (isIdle()) {
    document.body.classList.remove('idle');
    render();
  }
  clearTimeout(idleTimer);
  idleTimer = setTimeout(sleepUi, IDLE_AFTER);
}
function sleepUi() {
  if (video.paused || !$('panel').hidden) return;
  document.body.classList.add('idle');
}

const setIcon = (button, icon) => button.querySelector('use').setAttribute('href', `#i-${icon}`);

function clock(s) {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor(s / 60) % 60).padStart(h ? 2 : 1, '0');
  return `${h ? `${h}:` : ''}${mm}:${String(s % 60).padStart(2, '0')}`;
}

function range() {
  if (!live) return [0, Number.isFinite(video.duration) ? video.duration : 0];
  const s = video.seekable;
  return s.length ? [s.start(0), hls?.liveSyncPosition ?? s.end(s.length - 1)] : [0, 0];
}

const behindLive = () => range()[1] - video.currentTime;

let seeking = false;
function render() {
  if (isIdle()) return; // unsichtbar: nichts zeichnen
  const [from, to] = range();
  const span = to - from;
  const pct = (t) => `${span > 0 ? Math.min(100, Math.max(0, ((t - from) / span) * 100)) : 0}%`;
  $('seek').hidden = live && span < 30;
  if (!seeking) {
    $('seek').min = from;
    $('seek').max = to || 1;
    $('seek').value = video.currentTime;
    $('seek').style.setProperty('--p', pct(video.currentTime));
  }
  $('seek').style.setProperty('--b', pct(video.currentTime + bufferedAhead()));

  const behind = behindLive();
  $('time').textContent = live ? (behind > 10 ? `−${clock(behind)}` : '') : `${clock(video.currentTime)} / ${clock(to)}`;
  $('live').hidden = !live;
  $('live').classList.toggle('edge', live && behind <= 10);
  $('speedRow').hidden = live;
  if (!$('panel').hidden) renderStats();
}

function renderVolume() {
  const v = video.muted ? 0 : video.volume;
  if (!video.muted) {
    soundPending = false;
    $('unmute').hidden = true;
  }
  $('volume').value = v;
  $('volume').style.setProperty('--p', `${v * 100}%`);
  $('volume').style.setProperty('--b', `${v * 100}%`);
  setIcon($('mute'), v ? 'vol' : 'mute');
}

function renderStats() {
  const level = hls?.levels[hls.currentLevel];
  const q = video.getVideoPlaybackQuality();
  $('stats').textContent = [
    [video.videoWidth && `${video.videoWidth}×${video.videoHeight}`, level?.videoCodec, level?.bitrate && `${(level.bitrate / 1e6).toFixed(1).replace('.', ',')} Mbit/s`].filter(Boolean).join(' · '),
    `Puffer ${Math.round(bufferedAhead())} s · ${q.droppedVideoFrames} von ${q.totalVideoFrames} Bildern verworfen`,
  ].filter(Boolean).join('\n');
}

function options(select, list, selected) {
  select.replaceChildren(...list.map(([value, label]) => new Option(label, value, false, value === selected)));
}
function fillQuality() {
  if (!hls) return;
  $('qualityRow').hidden = hls.levels.length < 2;
  const levels = hls.levels.map((l, i) => ({ l, i })).sort((a, b) => b.l.height - a.l.height || b.l.bitrate - a.l.bitrate);
  const twins = (h) => levels.filter(({ l }) => l.height === h).length > 1;
  const name = (l) => {
    const rate = `${(l.bitrate / 1e6).toFixed(1).replace('.', ',')} Mbit/s`;
    return l.height ? `${l.height}p${twins(l.height) ? ` (${rate})` : ''}` : l.bitrate ? rate : 'Original';
  };
  options($('quality'), [[-1, 'Automatisch'], ...levels.map(({ l, i }) => [i, name(l)])], hls.autoLevelEnabled ? -1 : hls.loadLevel);
}
function fillAudio() {
  const tracks = hls?.audioTracks ?? [];
  $('audioRow').hidden = tracks.length < 2;
  options($('audio'), tracks.map((t, i) => [i, t.name || t.lang || `Spur ${i + 1}`]), hls?.audioTrack);
}
function fillSubs() {
  const tracks = hls?.subtitleTracks ?? [];
  $('subsRow').hidden = !tracks.length;
  options($('subs'), [[-1, 'Aus'], ...tracks.map((t, i) => [i, t.name || t.lang || `Spur ${i + 1}`])], hls?.subtitleTrack);
}

let toastTimer = 0;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
}

function togglePanel(open = $('panel').hidden) {
  $('panel').hidden = !open;
  $('settings').setAttribute('aria-expanded', String(open));
  if (open) renderStats();
  wake();
}
const togglePlay = () => (video.paused ? start() : video.pause());
function seekTo(t) {
  const [from, to] = range();
  video.currentTime = Math.min(to, Math.max(from, t));
}
function setVolume(v) {
  video.volume = Math.min(1, Math.max(0, v));
  video.muted = video.volume === 0;
}
function toLive() {
  const edge = hls?.liveSyncPosition;
  if (edge) video.currentTime = edge;
  start();
}
async function fullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    toast('Diese Seite erlaubt kein Vollbild. Öffne den Player in einem eigenen Tab.');
  }
}
async function pip() {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else await video.requestPictureInPicture();
  } catch {
    toast('Bild im Bild ist hier nicht möglich.');
  }
}
const position = () => ({ play: !video.paused, muted: video.muted && !soundPending, volume: video.volume, time: live ? 0 : video.currentTime });

// Buttons
$('pip').hidden = !document.pictureInPictureEnabled; // fehlt in älterem Firefox
$('play').onclick = togglePlay;
$('big').onclick = start;
$('mute').onclick = () => (video.muted ? unmute() : (video.muted = true));
$('unmute').onclick = unmute;
$('live').onclick = toLive;
$('full').onclick = fullscreen;
$('pip').onclick = pip;
$('settings').onclick = () => togglePanel();
$('restore').onclick = () => post('player:restore', { resume: position() });
$('popout').onclick = () => { const start = { ...position(), play: true }; video.pause(); post('player:popout', { start }); };
$('retry').onclick = () => load(live ? 0 : video.currentTime, true);
$('quality').onchange = (e) => { hls.nextLevel = Number(e.target.value); };
$('audio').onchange = (e) => { hls.audioTrack = Number(e.target.value); };
$('subs').onchange = (e) => { hls.subtitleTrack = Number(e.target.value); hls.subtitleDisplay = hls.subtitleTrack >= 0; };
$('speed').onchange = (e) => { video.playbackRate = Number(e.target.value); };
$('volume').oninput = (e) => setVolume(Number(e.target.value));
$('volume').onchange = () => chrome.storage.local.set({ volume: video.volume });

$('seek').oninput = (e) => {
  seeking = true;
  const { min, max, value } = e.target;
  e.target.style.setProperty('--p', `${((value - min) / (max - min)) * 100}%`);
  if (!live) $('time').textContent = `${clock(value)} / ${clock(max)}`;
};
$('seek').onchange = (e) => { seeking = false; seekTo(Number(e.target.value)); };

// Video
video.onclick = () => {
  if (!$('panel').hidden) togglePanel(false);
  else if (soundPending) unmute();
  else togglePlay();
};
video.ondblclick = fullscreen;
video.ontimeupdate = render;
video.onprogress = render;
video.onseeked = render;
video.onvolumechange = renderVolume;
video.onplay = () => { $('big').hidden = true; setIcon($('play'), 'pause'); wake(); };
video.onpause = () => { stopStallWatch(); setIcon($('play'), 'play'); wake(); };
video.onwaiting = () => { $('spinner').hidden = false; if (played) watchStall(); };
video.oncanplay = () => { $('spinner').hidden = true; };
video.onloadeddata = () => {
  clearTimeout(startTimer);
  $('spinner').hidden = true;
  const r = session.resume;
  if (r && !live && Math.abs(r.duration - video.duration) < 2) video.currentTime = r.time;
  session.resume = null;
  render();
};
video.onplaying = () => {
  stopStallWatch();
  $('spinner').hidden = true;
  if (!played) { played = true; post('player:playing'); }
};

addEventListener('pointermove', wake);
document.addEventListener('pointerleave', sleepUi);
addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.altKey || e.metaKey || !session) return;
  const el = e.target;
  if (el.tagName === 'SELECT' && e.key !== 'Escape') return;
  if (el.tagName === 'INPUT' && e.key.startsWith('Arrow')) return;
  if (el.tagName === 'BUTTON' && (e.key === ' ' || e.key === 'Enter')) return;
  const key = e.key.toLowerCase();
  const actions = {
    ' ': togglePlay, k: togglePlay, f: fullscreen, p: pip,
    m: () => $('mute').click(),
    arrowleft: () => seekTo(video.currentTime - 5), arrowright: () => seekTo(video.currentTime + 5),
    j: () => seekTo(video.currentTime - 10), l: () => seekTo(video.currentTime + 10),
    arrowup: () => setVolume(video.volume + 0.05), arrowdown: () => setVolume(video.volume - 0.05),
    escape: () => togglePanel(false),
  };
  const action = actions[key] ?? (/^\d$/.test(key) && !live ? () => seekTo((range()[1] * key) / 10) : null);
  if (!action) return;
  e.preventDefault();
  action();
  wake();
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'content:gesture' && msg.token === token) {
    gestureArrived();
    if (soundPending) unmute();
    return;
  }
  if (msg?.type === 'player:pause' && session?.mode !== 'tab') video.pause();
});
// Aus dem Vor/Zurück-Cache geholt: Die Sitzung gibt es dann nicht mehr.
addEventListener('pageshow', (e) => { if (e.persisted) globalThis.location.reload(); });

renderVolume();
wake();
init();
