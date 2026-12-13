/* settings.js — persisted user preferences + device capability detection */

const SETTINGS_KEY = 'radio_settings_v1';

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
  const touch = isTouchDevice();
  return {
    visualizer: !touch,
    asciiFilter: true,
    asciiResolution: 10,
    asciiContours: false,
    asciiEdgeText: '│░▒▓█▓▒░│',
    titleCard: true,
    customCharset: ' .:-=+*#%@',
    panelHistory: true,
    panelChat: true,
    panelHearts: true,
    panelCover: true,
    zenMode: !touch,
    zenDelay: 16,
    metadataDelay: 4.5,
    volume: 0.8,
  };
}

function clamp(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeSettings(raw) {
  const defaults = getDefaultSettings();
  if (!raw || typeof raw !== 'object') return defaults;

  const charset =
    typeof raw.customCharset === 'string' && raw.customCharset.length > 0
      ? raw.customCharset.slice(0, 20)
      : defaults.customCharset;

  const edgeText =
    typeof raw.asciiEdgeText === 'string' && raw.asciiEdgeText.trim().length > 0
      ? raw.asciiEdgeText.slice(0, 64)
      : defaults.asciiEdgeText;

  return {
    visualizer: typeof raw.visualizer === 'boolean' ? raw.visualizer : defaults.visualizer,
    asciiFilter: typeof raw.asciiFilter === 'boolean' ? raw.asciiFilter : defaults.asciiFilter,
    asciiResolution: Math.round(clamp(raw.asciiResolution, 2, 32, defaults.asciiResolution)),
    asciiContours: typeof raw.asciiContours === 'boolean' ? raw.asciiContours : defaults.asciiContours,
    asciiEdgeText: edgeText,
    titleCard: typeof raw.titleCard === 'boolean' ? raw.titleCard : defaults.titleCard,
    customCharset: charset,
    panelHistory: typeof raw.panelHistory === 'boolean' ? raw.panelHistory : defaults.panelHistory,
    panelChat: typeof raw.panelChat === 'boolean' ? raw.panelChat : defaults.panelChat,
    panelHearts: typeof raw.panelHearts === 'boolean' ? raw.panelHearts : defaults.panelHearts,
    panelCover: typeof raw.panelCover === 'boolean' ? raw.panelCover : defaults.panelCover,
    zenMode: typeof raw.zenMode === 'boolean' ? raw.zenMode : defaults.zenMode,
    zenDelay: Math.round(clamp(raw.zenDelay, 2, 300, defaults.zenDelay)),
    metadataDelay: Math.round(clamp(raw.metadataDelay, 0, 15, defaults.metadataDelay) * 2) / 2,
    volume: clamp(raw.volume, 0, 1, defaults.volume),
  };
}

let currentSettings = loadSettings();
const subscribers = new Set();

function loadSettings() {
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    if (!raw) return getDefaultSettings();
    return sanitizeSettings(JSON.parse(raw));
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
