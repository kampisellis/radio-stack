/* state.js — central client state, API calls, and per-station theme application */

const THEME_STORAGE_KEY = 'radio_theme_v1';
const DEV_THEMES_STORAGE_KEY = 'radio_dev_themes_v1';
const LAST_STATION_KEY = 'radio_last_station_v1';
const HINT_DISMISSED_KEY = 'radio_station_hint_dismissed_v1';
const HEX_RE = /^#[0-9a-fA-F]{3,8}$/;

export const state = {
  siteName: 'radio muega',
  mockMode: false,
  totalListeners: 0,
  stations: [],
  stationsBySlug: new Map(),
  history: new Map(),
  chat: [],
  hearts: [],
  currentSlug: null,
  loaded: false,
};

export function getSavedStationSlug() {
  try {
    return window.localStorage.getItem(LAST_STATION_KEY) || '';
  } catch (_) {
    return '';
  }
}

export function saveStationSlug(slug) {
  try {
    window.localStorage.setItem(LAST_STATION_KEY, slug);
  } catch (_) {
    // Ignore
  }
}

export function isHintDismissed() {
  try {
    return window.localStorage.getItem(HINT_DISMISSED_KEY) === '1';
  } catch (_) {
    return false;
  }
}

export function dismissHint() {
  try {
    window.localStorage.setItem(HINT_DISMISSED_KEY, '1');
  } catch (_) {
    // Ignore
  }
}

export function getCurrentStation() {
  if (!state.currentSlug) return null;
  return state.stationsBySlug.get(state.currentSlug) || null;
}

function loadDevThemes() {
  try {
    const raw = window.localStorage.getItem(DEV_THEMES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveDevThemes(map) {
  try {
    window.localStorage.setItem(DEV_THEMES_STORAGE_KEY, JSON.stringify(map));
  } catch (_) {
    // Ignore
  }
}

function sanitizeTheme(theme) {
  const out = {};
  if (!theme || typeof theme !== 'object') return out;
  if (typeof theme.accent === 'string' && HEX_RE.test(theme.accent)) out.accent = theme.accent;
  if (typeof theme.bg === 'string' && HEX_RE.test(theme.bg)) out.bg = theme.bg;
  if (typeof theme.menuBg === 'string' && HEX_RE.test(theme.menuBg)) out.menuBg = theme.menuBg;
  if (typeof theme.menuText === 'string' && HEX_RE.test(theme.menuText)) out.menuText = theme.menuText;
  return out;
}

export function getEffectiveStationTheme(station) {
  const base = sanitizeTheme(station && station.theme);
  if (!station || !station.slug) return base;
  const overrides = loadDevThemes();
  const custom = sanitizeTheme(overrides[station.slug]);
  return { ...base, ...custom };
}

export function setStationThemeOverride(slug, patch) {
  if (!slug) return;
  const overrides = loadDevThemes();
  const prev = sanitizeTheme(overrides[slug]);
  const next = sanitizeTheme({ ...prev, ...patch });
  overrides[slug] = next;
  saveDevThemes(overrides);
}

export function clearStationThemeOverride(slug) {
  if (!slug) return;
  const overrides = loadDevThemes();
  if (Object.prototype.hasOwnProperty.call(overrides, slug)) {
    delete overrides[slug];
    saveDevThemes(overrides);
  }
}

export function applyThemeColors(theme) {
  const safeTheme = sanitizeTheme(theme);
  const root = document.documentElement;

  if (safeTheme.accent) {
    root.style.setProperty('--theme-color', safeTheme.accent);
  }
  if (safeTheme.bg) {
    root.style.setProperty('--bg-color', safeTheme.bg);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', safeTheme.bg);
  }
  if (safeTheme.menuBg) {
    root.style.setProperty('--menu-bg', safeTheme.menuBg);
  }
  if (safeTheme.menuText) {
    root.style.setProperty('--menu-text', safeTheme.menuText);
  }

  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(safeTheme));
  } catch (_) {
    // Ignore
  }
  return safeTheme;
}

export function applyStationTheme(station) {
  if (!station) return;
  const effective = getEffectiveStationTheme(station);
  applyThemeColors(effective);
}

export function hydrateState(payload) {
  state.siteName = typeof payload.site_name === 'string' && payload.site_name ? payload.site_name : 'radio muega';
  state.mockMode = Boolean(payload.mock_mode);
  state.totalListeners = Number(payload.total_listeners) || 0;

  state.stations = Array.isArray(payload.stations) ? payload.stations : [];
  state.stationsBySlug = new Map();
  for (const st of state.stations) {
    state.stationsBySlug.set(st.slug, st);
  }

  state.history = new Map();
  if (payload.history && typeof payload.history === 'object') {
    for (const [slug, items] of Object.entries(payload.history)) {
      state.history.set(slug, Array.isArray(items) ? items : []);
    }
  }

  state.chat = Array.isArray(payload.chat) ? payload.chat : [];
  state.hearts = Array.isArray(payload.hearts) ? payload.hearts : [];

  if (!state.currentSlug || !state.stationsBySlug.has(state.currentSlug)) {
    const saved = getSavedStationSlug();
    if (saved && state.stationsBySlug.has(saved)) {
      state.currentSlug = saved;
    } else if (state.stationsBySlug.has('groove')) {
      state.currentSlug = 'groove';
    } else if (state.stations.length > 0) {
      state.currentSlug = state.stations[0].slug;
    }
  }

  state.loaded = true;
}

export function applyListenersUpdate(snap) {
  if (!snap || typeof snap !== 'object') return;
  if (typeof snap.total === 'number') {
    state.totalListeners = snap.total;
  }
  if (snap.by_station && typeof snap.by_station === 'object') {
    for (const st of state.stations) {
      if (typeof snap.by_station[st.slug] === 'number') {
        st.listeners = snap.by_station[st.slug];
      }
    }
  }
}

export function applyTrackUpdate(evt) {
  if (!evt || typeof evt !== 'object' || !evt.station) return null;
  const st = state.stationsBySlug.get(evt.station);
  if (!st) return null;

  if (evt.now_playing) {
    st.now_playing = evt.now_playing;
  }
  if (evt.history && typeof evt.history === 'object') {
    const list = state.history.get(evt.station) || [];
    const exists = typeof evt.history.id === 'number' && list.some((h) => h.id === evt.history.id);
    if (!exists) {
      list.unshift(evt.history);
      if (list.length > 50) list.length = 50;
      state.history.set(evt.station, list);
    }
  }
  return st;
}

export function appendChatMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (typeof msg.id === 'number' && state.chat.some((m) => m.id === msg.id)) {
    return false;
  }
  state.chat.push(msg);
  if (state.chat.length > 200) {
    state.chat.splice(0, state.chat.length - 200);
  }
  return true;
}

export function removeChatMessage(id) {
  const idx = state.chat.findIndex((m) => m.id === id);
  if (idx === -1) return false;
  state.chat.splice(idx, 1);
  return true;
}

export function clearChatMessages() {
  state.chat = [];
}

export function prependHeartItem(heart) {
  if (!heart || typeof heart !== 'object') return false;
  if (typeof heart.id === 'number' && state.hearts.some((h) => h.id === heart.id)) {
    return false;
  }
  state.hearts.unshift(heart);
  if (state.hearts.length > 100) {
    state.hearts.length = 100;
  }
  return true;
}

export function clearHearts() {
  state.hearts = [];
}

export async function fetchState() {
  const res = await fetch('/api/state', {
    method: 'GET',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`GET /api/state failed (${res.status})`);
  }
  return res.json();
}

async function postJSON(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    // Non-JSON error body
  }
  if (!res.ok) {
    const errMsg = data && typeof data.error === 'string' ? data.error : `Request failed (${res.status})`;
    const err = new Error(errMsg);
    err.status = res.status;
    throw err;
  }
  return data;
}

export function postChat({ username, message, station }) {
  return postJSON('/api/chat', { username, message, station });
}

export function postHeart({ station, username }) {
  return postJSON('/api/hearts', { station, username });
}

export function postReport({ station, reason, suggested_station, note }) {
  return postJSON('/api/report', {
    station,
    reason,
    suggested_station: suggested_station || '',
    note: note || '',
  });
}

const TITLE_TRACK_NUM_RE = /^\s*\d{1,2}\s*(?:[.)]\s+|\s+-\s+)/;

function splitDashPair(text) {
  for (const sep of [' - ', ' – ', ' — ']) {
    const idx = text.indexOf(sep);
    if (idx > 0) {
      const left = text.slice(0, idx).trim();
      const right = text.slice(idx + sep.length).trim();
      if (left && right) return [left, right];
    }
  }
  return null;
}

function normKey(s) {
  return String(s || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

// Matches either a literal HTML entity (kept intact, e.g. "&amp;") or an ASCII ';' artist separator.
const ARTIST_SEP_RE = /(&#?[A-Za-z0-9]+;)|\s*;\s*/g;

/**
 * Display-only: turns multi-artist ID3 separators into commas
 * ("Air; Beth Hirsch" / "Artist A;Artist B" -> "Air, Beth Hirsch" / "Artist A, Artist B").
 * Only ever applied to the ARTIST part, so Greek question marks at the end of titles
 * ("Τι άλλο να κάνω;") stay untouched. Never used for API payloads (hearts/chat/report send no track strings).
 */
export function formatArtistDisplay(artist) {
  if (typeof artist !== 'string' || artist.indexOf(';') === -1) return artist;
  return artist
    .replace(ARTIST_SEP_RE, (m, entity) => entity || ', ')
    .replace(/(?:\s*,\s*){2,}/g, ', ')
    .replace(/^[\s,]+|[\s,]+$/g, '')
    .replace(/\s{2,}/g, ' ');
}

/**
 * Normalizes and deduplicates track Artist & Title so UI never shows 3 fields
 * (no album injected into track display) or duplicated "Artist - Artist - Title".
 */
export function normalizeTrackParts(np) {
  if (!np || typeof np !== 'object') {
    return { artist: '', title: '' };
  }
  let artist = typeof np.artist === 'string' ? np.artist.trim().replace(/\s+/g, ' ') : '';
  let title = typeof np.title === 'string' ? np.title.trim().replace(/\s+/g, ' ') : '';

  if (title) {
    const stripped = title.replace(TITLE_TRACK_NUM_RE, '').trim();
    if (stripped) title = stripped;
  }

  let isUnknownArtist = !artist || /^unknown(\s+artist)?$/i.test(artist);

  if (isUnknownArtist && title) {
    const pair = splitDashPair(title);
    if (pair) {
      artist = pair[0];
      title = pair[1];
      isUnknownArtist = false;
    }
  }

  if (!isUnknownArtist && title) {
    const artistKey = normKey(formatArtistDisplay(artist));
    for (let pass = 0; pass < 2; pass++) {
      const pair = splitDashPair(title);
      if (!pair) break;
      if (normKey(formatArtistDisplay(pair[0])) === artistKey) {
        title = pair[1];
        continue;
      }
      break;
    }
    const stripped = title.replace(TITLE_TRACK_NUM_RE, '').trim();
    if (stripped) title = stripped;
  }

  return {
    artist: isUnknownArtist ? '' : formatArtistDisplay(artist),
    title,
  };
}

export function formatTrackDisplay(np) {
  const { artist, title } = normalizeTrackParts(np);
  if (!artist && !title) {
    return 'Waiting for signal...';
  }
  if (artist && title) return `${artist} - ${title}`;
  return title || artist;
}

export function formatTrackShort(np) {
  const { artist, title } = normalizeTrackParts(np);
  if (!artist && !title) return '';
  if (artist && title) return `${artist} - ${title}`;
  return title || artist;
}

export function formatTimeHHMM(isoString) {
  if (!isoString) return '--:--';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '--:--';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}
