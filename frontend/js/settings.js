/* settings.js — persisted user preferences + device capability detection */

const SETTINGS_KEY = 'radio_settings_v6';
const LEGACY_V5_KEY = 'radio_settings_v5';
const LEGACY_V4_KEY = 'radio_settings_v4';
const LEGACY_V3_KEY = 'radio_settings_v3';
const LEGACY_V2_KEY = 'radio_settings_v2';
const LEGACY_V1_KEY = 'radio_settings_v1';
const LEGACY_DEFAULT_CHARSET = ' .:-=+*#%@';
const LEGACY_DEFAULT_RESOLUTION = 10;
const VALID_VISUAL_MODES = new Set(['auto', 'ascii', 'hybrid', 'fluid']);
const VALID_VISUAL_ENGINES = new Set(['milkdrop', 'procedural']);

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
    visualizer: true,
    visualEngine: 'milkdrop',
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
    zenMode: !touch,
    zenDelay: 30,
    metadataDelay: 4.5,
    volume: 0.8,
  };
}

function clamp(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeVisualEngine(rawEngine) {
  if (typeof rawEngine === 'string' && VALID_VISUAL_ENGINES.has(rawEngine)) {
    return rawEngine;
  }
  return 'milkdrop';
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

function sanitizeSettings(raw) {
  const defaults = getDefaultSettings();
  if (!raw || typeof raw !== 'object') return defaults;

  const charset = typeof raw.customCharset === 'string' ? raw.customCharset.slice(0, 20) : defaults.customCharset;

  const edgeText =
    typeof raw.asciiEdgeText === 'string' && raw.asciiEdgeText.trim().length > 0
      ? raw.asciiEdgeText.slice(0, 64)
      : defaults.asciiEdgeText;

  const visualEngine = sanitizeVisualEngine(raw.visualEngine);
  const visualMode = sanitizeVisualMode(raw.visualMode, raw.asciiFilter);

  return {
    visualizer: typeof raw.visualizer === 'boolean' ? raw.visualizer : defaults.visualizer,
    visualEngine,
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
    if (raw) {
      return sanitizeSettings(JSON.parse(raw));
    }
    // Migrate v5 preferences cleanly into v6 (making Butterchurn WASM + GPU ASCII default while keeping all user preferences)
    const v5Raw = window.localStorage.getItem(LEGACY_V5_KEY);
    if (v5Raw) {
      const legacy = JSON.parse(v5Raw);
      if (legacy && typeof legacy === 'object') {
        const migrated = sanitizeSettings({
          ...legacy,
          visualEngine: 'milkdrop',
        });
        persistSettings(migrated);
        return migrated;
      }
    }
    // Migrate v4 preferences cleanly into v6
    const v4Raw = window.localStorage.getItem(LEGACY_V4_KEY);
    if (v4Raw) {
      const legacy = JSON.parse(v4Raw);
      if (legacy && typeof legacy === 'object') {
        const migrated = sanitizeSettings({
          ...legacy,
          visualEngine: 'milkdrop',
          flowSpeed: 1.0,
        });
        persistSettings(migrated);
        return migrated;
      }
    }
    // Migrate v3 preferences cleanly into v5 (activating station-adaptive asciiFontSize unless user customized resolution)
    const v3Raw = window.localStorage.getItem(LEGACY_V3_KEY);
    if (v3Raw) {
      const legacy = JSON.parse(v3Raw);
      if (legacy && typeof legacy === 'object') {
        const migrated = sanitizeSettings({
          ...legacy,
          asciiResolution:
            legacy.asciiResolution === LEGACY_DEFAULT_RESOLUTION ? null : legacy.asciiResolution,
        });
        persistSettings(migrated);
        return migrated;
      }
    }
    // Migrate v2 preferences cleanly into v4 (adopting visualMode: 'auto' and station-adaptive charset/resolution unless user customized them)
    const v2Raw = window.localStorage.getItem(LEGACY_V2_KEY);
    if (v2Raw) {
      const legacy = JSON.parse(v2Raw);
      if (legacy && typeof legacy === 'object') {
        const migrated = sanitizeSettings({
          ...legacy,
          visualMode: legacy.asciiFilter === false ? 'fluid' : 'auto',
          hybridGlow: null,
          asciiResolution:
            legacy.asciiResolution === LEGACY_DEFAULT_RESOLUTION ? null : legacy.asciiResolution,
          customCharset: legacy.customCharset === LEGACY_DEFAULT_CHARSET ? '' : legacy.customCharset || '',
        });
        persistSettings(migrated);
        return migrated;
      }
    }
    // Fallback migration from v1
    const v1Raw = window.localStorage.getItem(LEGACY_V1_KEY);
    if (v1Raw) {
      const legacy = JSON.parse(v1Raw);
      if (legacy && typeof legacy === 'object') {
        const migrated = sanitizeSettings({
          ...legacy,
          visualizer: true,
          visualMode: legacy.asciiFilter === false ? 'fluid' : 'auto',
          hybridGlow: null,
          asciiResolution:
            legacy.asciiResolution === LEGACY_DEFAULT_RESOLUTION ? null : legacy.asciiResolution,
          customCharset: legacy.customCharset === LEGACY_DEFAULT_CHARSET ? '' : legacy.customCharset || '',
          zenDelay: legacy.zenDelay === 16 ? 30 : legacy.zenDelay,
        });
        persistSettings(migrated);
        return migrated;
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
    window.localStorage.removeItem(LEGACY_V5_KEY);
    window.localStorage.removeItem(LEGACY_V4_KEY);
    window.localStorage.removeItem(LEGACY_V3_KEY);
    window.localStorage.removeItem(LEGACY_V2_KEY);
    window.localStorage.removeItem(LEGACY_V1_KEY);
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
