// Läuft in jedem Frame, tut aber nichts, bis der Hintergrunddienst sich meldet.
(() => {
  const NS = 'm3u8-direktplayer';
  const MIN_WIDTH = 200;
  const MIN_HEIGHT = 110;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Eingesetzte Player: token -> { frame, restore(resume), video? } */
  const mounts = new Map();
  /** Rahmen, die sich per postMessage gemeldet haben: nonce -> Fensterobjekt */
  const announced = new Map();
  let located = null;

  addEventListener('message', (e) => {
    if (e.data?.ns !== NS || typeof e.data.nonce !== 'string') return;
    announced.set(e.data.nonce, e.source);
    setTimeout(() => announced.delete(e.data.nonce), 10000);
  });

  // ------------------------------------------------------------- Suchen ---

  /** querySelectorAll, das bei Bedarf auch in Shadow DOMs schaut. */
  function findAll(selector, deep) {
    const out = [...document.querySelectorAll(selector)];
    if (!deep) return out;
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (!(el instanceof HTMLElement)) continue;
        // Firefox bietet dasselbe als Eigenschaft des Elements an.
        const shadow = chrome.dom?.openOrClosedShadowRoot ? chrome.dom.openOrClosedShadowRoot(el) : el.openOrClosedShadowRoot;
        if (!shadow) continue;
        out.push(...shadow.querySelectorAll(selector));
        walk(shadow);
      }
    };
    walk(document);
    return out;
  }

  const coverage = (r) => (r.width * r.height) / Math.max(1, innerWidth * innerHeight);

  function pickVideo(deep) {
    const covered = new Map([...mounts.values()].filter((m) => m.video).map((m) => [m.video, m.source]));
    return findAll('video', deep)
      .filter((v) => (v.currentSrc || v.src || v.srcObject) && covered.get(v) !== v.currentSrc)
      .map((v) => ({ v, r: v.getBoundingClientRect() }))
      .filter(({ r }) => r.width >= MIN_WIDTH && r.height >= MIN_HEIGHT)
      .sort((a, b) => (a.v.paused - b.v.paused) || (b.r.width * b.r.height - a.r.width * a.r.height))[0]?.v ?? null;
  }

  async function locate({ wait }) {
    const end = Date.now() + wait;
    let video = null;
    for (let i = 0; !(video = pickVideo(i % 4 === 3)) && Date.now() < end; i++) await sleep(250);

    const opaque = self.origin === 'null';
    // Ein Klick in den Embed galt dem Player. Auf der Hauptseite kann er alles
    // Mögliche gemeint haben, dort zählt nur, ob das Video wirklich läuft.
    const clicked = window !== top && navigator.userActivation?.hasBeenActive;
    if (!video) return { video: false, fills: false, opaque, state: { play: clicked, muted: false, volume: null, time: 0 } };

    for (let i = 0; i < 6 && video.paused && !clicked; i++) await sleep(200);
    located = video;
    return {
      video: true,
      fills: coverage(video.getBoundingClientRect()) >= 0.6,
      opaque,
      state: {
        play: !video.paused || Boolean(clicked),
        // Stumm starten viele Seiten nur, weil der Browser es verlangt. Echt
        // gewollt ist es bei Hintergrundvideos in Schleife.
        muted: video.muted && video.loop,
        volume: video.volume,
        time: Number.isFinite(video.duration) ? video.currentTime : 0,
      },
    };
  }

  function frameOf(nonce, deep) {
    const source = announced.get(nonce);
    return source ? findAll('iframe', deep).find((f) => f.contentWindow === source) ?? null : null;
  }

  async function claim({ nonce }) {
    for (let i = 0; i < 10 && !announced.has(nonce); i++) await sleep(50);
    const el = frameOf(nonce, false) ?? frameOf(nonce, true);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < MIN_WIDTH || r.height < MIN_HEIGHT) return null;
    return { fills: coverage(r) >= 0.85, opaque: self.origin === 'null' };
  }

  // ---------------------------------------------------------- Einsetzen ---

  function makeFrame(url) {
    const f = document.createElement('iframe');
    f.src = url;
    f.allow = 'autoplay; fullscreen; picture-in-picture';
    f.allowFullscreen = true;
    return f;
  }

  const setStyle = (el, css) => {
    for (const [k, v] of Object.entries(css)) el.style.setProperty(k, v, 'important');
  };

  function gone(token) {
    mounts.delete(token);
    chrome.runtime.sendMessage({ type: 'content:gone', token }).catch(() => {});
  }

  /** Tauscht den ganzen Embed-Rahmen aus; das Original wird dabei entladen. */
  function mountIframe(token, el, url) {
    const frame = makeFrame(url);
    const skip = new Set(['src', 'srcdoc', 'sandbox', 'allow', 'allowfullscreen', 'loading', 'csp', 'credentialless', 'name']);
    for (const { name, value } of el.attributes) if (!skip.has(name)) frame.setAttribute(name, value);

    const before = el.getBoundingClientRect();
    el.replaceWith(frame);
    const after = frame.getBoundingClientRect();
    if (Math.abs(before.width - after.width) > 4 || Math.abs(before.height - after.height) > 4) {
      setStyle(frame, { width: `${before.width}px`, height: `${before.height}px` });
    }
    setStyle(frame, { background: '#000' });

    const watcher = new MutationObserver((records) => {
      // Die Seite lädt einen anderen Server in den Rahmen: Original zurück, neue Adresse rein.
      const target = records.at(-1).target;
      const src = target.getAttribute('src');
      watcher.disconnect();
      if (frame.isConnected) frame.replaceWith(el);
      if (target === frame && src) el.setAttribute('src', src);
      gone(token);
    });
    const watch = { attributes: true, attributeFilter: ['src', 'srcdoc'] };
    watcher.observe(frame, watch);
    watcher.observe(el, watch);

    mounts.set(token, {
      frame,
      restore() {
        watcher.disconnect();
        if (frame.isConnected) frame.replaceWith(el);
      },
    });
  }

  /** Legt den Player über ein Video, das direkt in der Seite steckt. */
  function mountOverlay(token, video, url) {
    const frame = makeFrame(url);
    setStyle(frame, {
      position: 'absolute', display: 'block', border: '0', margin: '0', padding: '0', background: '#000',
      'max-width': 'none', 'max-height': 'none', 'min-width': '0', 'min-height': '0',
      transform: 'none', opacity: '1', visibility: 'visible', 'pointer-events': 'auto', 'z-index': '2147483646',
    });
    const place = () => {
      if (!video.isConnected) { stop(); frame.remove(); gone(token); return; }
      setStyle(frame, {
        left: `${video.offsetLeft}px`, top: `${video.offsetTop}px`,
        width: `${video.offsetWidth}px`, height: `${video.offsetHeight}px`,
      });
    };

    const wasMuted = video.muted;
    const source = video.currentSrc;
    let budget = 30; // gegen Endlosschleifen mit Seiten, die sofort wieder starten
    const hold = () => { if (budget-- > 0) video.pause(); };
    const onLoad = () => {
      // Kein Stream mehr, sondern eine normale Datei: Original wieder freigeben.
      if (video.currentSrc === source || !/^https?:/.test(video.currentSrc)) return;
      if (/m3u8/i.test(video.currentSrc)) return;
      mounts.get(token)?.restore({ play: true });
      gone(token);
    };
    const resize = new ResizeObserver(place);
    function stop() {
      resize.disconnect();
      removeEventListener('resize', place);
      video.removeEventListener('play', hold);
      video.removeEventListener('loadedmetadata', onLoad);
      video.muted = wasMuted;
    }

    video.pause();
    video.muted = true;
    video.addEventListener('play', hold);
    video.addEventListener('loadedmetadata', onLoad);
    video.after(frame);
    place();
    resize.observe(video);
    if (video.offsetParent) resize.observe(video.offsetParent);
    addEventListener('resize', place);

    mounts.set(token, {
      frame, video, source,
      restore(resume) {
        stop();
        frame.remove();
        if (resume?.time && Number.isFinite(video.duration)) video.currentTime = resume.time;
        if (resume?.play) video.play().catch(() => {});
      },
    });
  }

  function mount({ token, nonce, url }) {
    const replaced = [];
    if (nonce) {
      const el = frameOf(nonce, false) ?? frameOf(nonce, true);
      if (!el) return null;
      mountIframe(token, el, url);
    } else {
      if (!located?.isConnected) return null;
      for (const [t, m] of mounts) {
        if (m.video !== located) continue;
        m.restore();
        mounts.delete(t);
        replaced.push(t);
      }
      mountOverlay(token, located, url);
    }
    return { replaced };
  }

  // ------------------------------------------------------ Klick-Erlaubnis ---

  // Brave rechnet dem neuen Rahmen frühere Klicks auf der Website nicht an.
  // Eine Nachricht, die während eines Klicks gesendet wird, gibt ihn weiter.
  let armed = null;
  function passGesture(token) {
    if (!navigator.userActivation?.isActive) return false;
    chrome.runtime.sendMessage({ type: 'content:gesture', token }).catch(() => {});
    return true;
  }
  function onInput() {
    if (armed && passGesture(armed)) arm(null);
  }
  function arm(token) {
    armed = token;
    for (const type of ['pointerup', 'keydown']) {
      if (token) addEventListener(type, onInput, true);
      else removeEventListener(type, onInput, true);
    }
  }

  // -------------------------------------------------------- Nachrichten ---

  const handlers = {
    locate,
    claim,
    mount,
    announce({ nonce }) {
      parent.postMessage({ ns: NS, nonce }, '*');
      return true;
    },
    gesture({ token }) {
      return passGesture(token);
    },
    arm({ token }) {
      arm(token);
      return true;
    },
    alive: ({ token }) => Boolean(mounts.get(token)?.frame.isConnected),
    restore({ token, resume }) {
      mounts.get(token)?.restore(resume);
      mounts.delete(token);
      return true;
    },
    pause() {
      const v = pickVideo(true);
      v?.pause();
      return { time: v && Number.isFinite(v.duration) ? v.currentTime : 0 };
    },
  };

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    const handler = handlers[msg?.type];
    if (!handler) return false;
    Promise.resolve(handler(msg)).then(reply, () => reply(null));
    return true;
  });
})();
