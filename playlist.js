// Kleine, seiteneffektfreie Helfer rund um M3U8-Playlists.

const HLS_TYPE = /mpegurl/i;

/** Entfernt Low-Latency-Parameter, die sich bei jedem Abruf ändern. */
export function cleanUrl(url) {
  const u = new URL(url);
  u.hash = '';
  for (const name of [...u.searchParams.keys()]) {
    if (name.startsWith('_HLS_')) u.searchParams.delete(name);
  }
  return u.href;
}

/** Adresse ohne Query: bleibt gleich, wenn nur das Token wechselt. */
export function location(url) {
  const u = new URL(url);
  return u.origin + u.pathname;
}

export function looksLikePlaylist(url, contentType) {
  return /\.m3u8$/i.test(new URL(url).pathname) || HLS_TYPE.test(contentType || '');
}

function attributes(line) {
  const out = {};
  for (const m of line.matchAll(/([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g)) out[m[1]] = m[3] ?? m[2];
  return out;
}

/** DRM (Widevine, PlayReady, FairPlay). Normales AES-128 zählt nicht dazu. */
function isDrmKey(line) {
  const a = attributes(line);
  if (!a.METHOD || a.METHOD === 'NONE') return false;
  return a.METHOD !== 'AES-128' && a.METHOD !== 'AES-256' && a.METHOD !== 'AES-256-GCM'
    ? true
    : Boolean(a.KEYFORMAT && a.KEYFORMAT !== 'identity');
}

/** Liefert null, wenn der Text keine M3U8-Playlist ist. */
export function parsePlaylist(text, baseUrl) {
  if (!text.trimStart().startsWith('#EXTM3U')) return null;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const master = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'));
  const drm = lines.some((l) => /^#EXT-X-(SESSION-)?KEY:/.test(l) && isDrmKey(l));

  if (!master) {
    return { kind: 'media', live: !lines.includes('#EXT-X-ENDLIST'), drm, heights: [], children: [] };
  }

  const heights = new Set();
  const children = new Set();
  const add = (uri) => {
    try { children.add(cleanUrl(new URL(uri, baseUrl).href)); } catch { /* kaputte URI */ }
  };
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      const h = Number(attributes(line).RESOLUTION?.split('x')[1]);
      if (h) heights.add(h);
    } else if (line.startsWith('#EXT-X-MEDIA:') || line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
      const { URI } = attributes(line);
      if (URI) add(URI);
    } else if (!line.startsWith('#')) {
      add(line);
    }
  }
  return {
    kind: 'master',
    live: null, // steht nur in den Unter-Playlists
    drm,
    heights: [...heights].sort((a, b) => b - a),
    children: [...children],
  };
}

/** Gehört die Adresse zu einer Unter-Playlist dieses Masters? */
export function isChildOf(url, master) {
  if (master.children.includes(url)) return true;
  const loc = location(url);
  return loc !== location(master.url) && master.children.some((c) => location(c) === loc);
}
