/* settings.js — persisted user preferences + device capability detection */

const SETTINGS_KEY = 'radio_settings_v9';
const LEGACY_KEYS = ['radio_settings_v8', 'radio_settings_v7', 'radio_settings_v6', 'radio_settings_v5', 'radio_settings_v4'];
const LEGACY_DEFAULT_ZEN_DELAY = 30;
const STALE_KEYS = ['radio_preset_lock', 'radio_locked_preset', 'radio_viz_engine'];
const VALID_VISUAL_MODES = new Set(['auto', 'ascii', 'hybrid', 'fluid']);

export function isTouchDevice() {
  if (typeof window === 'undefined') return false;
  const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  return coarse || (navigator.maxTouchPoints || 0) > 0;
}

export function isIOSSafari() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const iOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return iOS;
}

export function getDefaultSettings() {
  return {
    visualizer: true,
    visualMode: 'auto',
    flowSpeed: 1.0,
    hybridGlow: null,
    asciiFilter: true,
    asciiResolution: null,
    asciiContours: false,
    asciiEdgeText: '│░▒▓█▓▒░│',
    titleCard: true,
    customCharset: '',
    panelHistory: true,
    panelChat: true,
    panelHearts: true,
    panelCover: true,
    zenMode: true,
    zenDelay: 60,
    metadataDelay: 4.5,
    volume: 0.8,
  };
}

function clamp(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeFlowSpeed(rawVal) {
  const n = Number(rawVal);
  if (!Number.isFinite(n)) return 1.0;
  return Math.round(Math.min(1.8, Math.max(0.4, n)) * 20) / 20;
}

function sanitizeVisualMode(rawMode, legacyAsciiFilter) {
  if (typeof rawMode === 'string' && VALID_VISUAL_MODES.has(rawMode)) {
    return rawMode;
  }
  if (legacyAsciiFilter === false) {
    return 'fluid';
  }
  return 'auto';
}

function sanitizeHybridGlow(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === '') return null;
  const n = Number(rawVal);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.min(0.5, Math.max(0, n)) * 100) / 100;
}

function sanitizeAsciiResolution(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === '') return null;
  const n = Number(rawVal);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.min(32, Math.max(6, n)) * 2) / 2;
}

function sanitizeZenDelay(rawVal, fallback) {
  if (rawVal === null || rawVal === undefined || rawVal === '') return fallback;
  const n = Number(rawVal);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0;
  return Math.round(Math.min(300, Math.max(2, n)));
}

function sanitizeSettings(raw) {
  const defaults = getDefaultSettings();
  if (!raw || typeof raw !== 'object') return defaults;

  const charset = typeof raw.customCharset === 'string' ? raw.customCharset.slice(0, 20) : defaults.customCharset;

  const edgeText =
    typeof raw.asciiEdgeText === 'string' && raw.asciiEdgeText.trim().length > 0
      ? raw.asciiEdgeText.slice(0, 64)
      : defaults.asciiEdgeText;

  const visualMode = sanitizeVisualMode(raw.visualMode, raw.asciiFilter);

  // Explicitly allowlist only clean v9 settings keys so stale/corrupt legacy flags
  // (e.g. presetLocked, lockedPreset, old engine/mode strings) can never stick.
  return {
    visualizer: typeof raw.visualizer === 'boolean' ? raw.visualizer : defaults.visualizer,
    visualMode,
    flowSpeed: sanitizeFlowSpeed(raw.flowSpeed),
    hybridGlow: sanitizeHybridGlow(raw.hybridGlow),
    asciiFilter: visualMode !== 'fluid',
    asciiResolution: sanitizeAsciiResolution(raw.asciiResolution),
    asciiContours: typeof raw.asciiContours === 'boolean' ? raw.asciiContours : defaults.asciiContours,
    asciiEdgeText: edgeText,
    titleCard: typeof raw.titleCard === 'boolean' ? raw.titleCard : defaults.titleCard,
    customCharset: charset,
    panelHistory: typeof raw.panelHistory === 'boolean' ? raw.panelHistory : defaults.panelHistory,
    panelChat: typeof raw.panelChat === 'boolean' ? raw.panelChat : defaults.panelChat,
    panelHearts: typeof raw.panelHearts === 'boolean' ? raw.panelHearts : defaults.panelHearts,
    panelCover: typeof raw.panelCover === 'boolean' ? raw.panelCover : defaults.panelCover,
    zenMode: typeof raw.zenMode === 'boolean' ? raw.zenMode : defaults.zenMode,
    zenDelay: sanitizeZenDelay(raw.zenDelay, defaults.zenDelay),
    metadataDelay: Math.round(clamp(raw.metadataDelay, 0, 15, defaults.metadataDelay) * 2) / 2,
    volume: clamp(raw.volume, 0, 1, defaults.volume),
  };
}

function purgeStaleKeys() {
  try {
    for (const key of STALE_KEYS) {
      window.localStorage.removeItem(key);
    }
  } catch (_) {
    // Ignore storage privacy errors
  }
}

let currentSettings = loadSettings();
const subscribers = new Set();

function loadSettings() {
  purgeStaleKeys();
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const clean = sanitizeSettings(parsed);
      return clean;
    }
    // Migrate v8/v7/v6/v5/v4 preferences cleanly into v9
    // (upgrading old default zenDelay 30s -> 60s from <=v7, and old touch default zenMode false -> true)
    for (const key of LEGACY_KEYS) {
      const legacyRaw = window.localStorage.getItem(key);
      if (legacyRaw) {
        try {
          const legacy = JSON.parse(legacyRaw);
          if (legacy && typeof legacy === 'object') {
            const migrated = sanitizeSettings(legacy);
            if (key !== 'radio_settings_v8' && Number(legacy.zenDelay) === LEGACY_DEFAULT_ZEN_DELAY) {
              migrated.zenDelay = getDefaultSettings().zenDelay;
            }
            if (isTouchDevice() && legacy.zenMode === false) {
              migrated.zenMode = true;
            }
            persistSettings(migrated);
            return migrated;
          }
        } catch (_) {
          // Corrupted legacy JSON — discard and keep checking
          try {
            window.localStorage.removeItem(key);
          } catch (_) {
            // Ignore
          }
        }
      }
    }
    return getDefaultSettings();
  } catch (_) {
    return getDefaultSettings();
  }
}

function persistSettings(next) {
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  } catch (_) {
    // Ignore storage quota / privacy errors
  }
}

export function getSettings() {
  return { ...currentSettings };
}

export function updateSettings(patch) {
  const prev = currentSettings;
  currentSettings = sanitizeSettings({ ...currentSettings, ...patch });
  persistSettings(currentSettings);
  for (const cb of subscribers) {
    cb(currentSettings, prev);
  }
  return currentSettings;
}

export function resetSettings() {
  const prev = currentSettings;
  currentSettings = getDefaultSettings();
  try {
    window.localStorage.removeItem(SETTINGS_KEY);
    for (const key of LEGACY_KEYS) {
      window.localStorage.removeItem(key);
    }
    purgeStaleKeys();
  } catch (_) {
    // Ignore
  }
  for (const cb of subscribers) {
    cb(currentSettings, prev);
  }
  return currentSettings;
}

export function subscribeSettings(cb) {
  subscribers.add(cb);
  return () => subscribers.delete(cb);
}
