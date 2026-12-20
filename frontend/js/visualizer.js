/* visualizer.js — Clean Butterchurn WASM + WebGL2 GPU ASCII pipeline with monotonic auto-cycling, per-station decks, WebGL recovery & kick-onset reactivity */

import { isTouchDevice } from './settings.js';
import { createAsciiRenderer } from './ascii-gpu.js';
import { STATION_PRESET_POOLS } from './preset-pools.js';
import { normalizeTrackParts, formatTrackShort } from './state.js';

const TITLE_CARD_DURATION_MS = 7800;
const ASCII_BANNER_FADE_IN_MS = 1400;
const ASCII_BANNER_HOLD_MS = 5400;
const ASCII_BANNER_FADE_OUT_MS = 2400;
const ASCII_BANNER_TOTAL_MS = ASCII_BANNER_FADE_IN_MS + ASCII_BANNER_HOLD_MS + ASCII_BANNER_FADE_OUT_MS;

const TRACK_CHANGE_COOLDOWN_MS = 8000;
const BEAT_SYNC_HARD_TIMEOUT_MS = 1500;
const RESHUFFLE_TAIL_GUARD = 5;
const MAX_PRESET_SHADER_CHARS = 4800;
const MAX_CONSECUTIVE_RENDER_ERRORS = 6;
const MAX_INIT_RETRIES = 2;
const FALLBACK_CHARSET = ' .,:;-~=+*#%@';

// Empirically identified WASM-trapping presets excluded from every pool
const BLOCKED_PRESETS = new Set([
  'Flexi + Martin - astral projection',
  'Rovastar & Loadus + Zylot - FractalDrop (Spark Machine v2.0)',
]);

const BUILTIN_SAMPLERS = new Set([
  'sampler_main', 'sampler_fw_main', 'sampler_fc_main', 'sampler_pw_main', 'sampler_pc_main',
  'sampler_blur1', 'sampler_blur2', 'sampler_blur3',
  'sampler_noise_lq', 'sampler_noise_lq_lite', 'sampler_noise_mq', 'sampler_noise_hq',
  'sampler_pw_noise_lq', 'sampler_noisevol_lq', 'sampler_noisevol_hq',
  'sampler_fw_noise_lq', 'sampler_fc_noise_lq', 'sampler_pc_noise_lq',
  'sampler_fw_noise_mq', 'sampler_fc_noise_mq', 'sampler_pw_noise_mq', 'sampler_pc_noise_mq',
  'sampler_fw_noise_hq', 'sampler_fc_noise_hq', 'sampler_pw_noise_hq', 'sampler_pc_noise_hq',
  'sampler_pw_noise_lq_lite', 'sampler_fw_noise_lq_lite', 'sampler_fc_noise_lq_lite', 'sampler_pc_noise_lq_lite',
  'sampler_pw_noisevol_lq', 'sampler_fw_noisevol_lq', 'sampler_fc_noisevol_lq', 'sampler_pc_noisevol_lq',
  'sampler_pw_noisevol_hq', 'sampler_fw_noisevol_hq', 'sampler_fc_noisevol_hq', 'sampler_pc_noisevol_hq',
]);

// Station-curated visual & audio-reactivity profiles (32 distinct flash/washout-screened WASM presets per station, 0 overlaps)
export const STATION_VISUAL_PROFILES = {
  riot: {
    label: 'RIOT',
    defaultMode: 'ascii',
    hybridGlow: 0.11,
    zenGlow: 0.2,
    asciiFontSize: 12.5,
    targetFps: 36,
    baseFlow: 0.5,
    cycleMs: 22000,
    blendSec: 4.0,
    beatSyncWaitQuiet: false,
    charset: ' .,:;-~=+*#%@',
    colorMix: 0.62,
    secondaryRGB: [255, 195, 145],
    analysisGain: 0.68,
    analysisEQ: { type: 'highshelf', frequency: 1800, Q: 0.7, gain: -10 },
    bandWeights: { bass: 0.78, mid: 0.18, high: 0.04 },
    kickMix: { sub: 0.92, mid: 0.08 },
    kickSensitivity: 1.08,
    beatFloor: 0.036,
    attack: 0.3,
    release: 0.095,
    beatRelease: 0.1,
    contrast: 1.24,
    blackFloor: 0.12,
    gamma: 1.12,
    highlightKnee: 0.58,
    react: [0.024, 0.07, 0.0, 0.03],
    beatBoost: 0.21,
    bassFlowBoost: 0.14,
    sparkleStrength: 0.0,
    presets: STATION_PRESET_POOLS.riot,
  },
  asphalt: {
    label: 'ASPHALT',
    defaultMode: 'ascii',
    hybridGlow: 0.12,
    zenGlow: 0.22,
    asciiFontSize: 12.5,
    targetFps: 36,
    baseFlow: 0.46,
    cycleMs: 24000,
    blendSec: 4.4,
    beatSyncWaitQuiet: false,
    charset: ' .,:;-+=xX$#@',
    colorMix: 0.66,
    secondaryRGB: [68, 220, 255],
    analysisGain: 0.7,
    analysisEQ: { type: 'highshelf', frequency: 1700, Q: 0.7, gain: -10 },
    bandWeights: { bass: 0.84, mid: 0.14, high: 0.02 },
    kickMix: { sub: 0.96, mid: 0.04 },
    kickSensitivity: 1.1,
    beatFloor: 0.034,
    attack: 0.28,
    release: 0.09,
    beatRelease: 0.095,
    contrast: 1.24,
    blackFloor: 0.12,
    gamma: 1.12,
    highlightKnee: 0.58,
    react: [0.026, 0.08, 0.008, 0.03],
    beatBoost: 0.22,
    bassFlowBoost: 0.15,
    sparkleStrength: 0.0,
    presets: STATION_PRESET_POOLS.asphalt,
  },
  pulse: {
    label: 'PULSE',
    defaultMode: 'hybrid',
    hybridGlow: 0.18,
    zenGlow: 0.3,
    asciiFontSize: 12,
    targetFps: 36,
    baseFlow: 0.5,
    cycleMs: 24000,
    blendSec: 4.8,
    beatSyncWaitQuiet: false,
    charset: ' .,:;-~=+*x#%@',
    colorMix: 0.72,
    secondaryRGB: [32, 224, 255],
    analysisGain: 0.72,
    analysisEQ: { type: 'highshelf', frequency: 2000, Q: 0.7, gain: -9 },
    bandWeights: { bass: 0.86, mid: 0.12, high: 0.02 },
    kickMix: { sub: 0.96, mid: 0.04 },
    kickSensitivity: 1.12,
    beatFloor: 0.034,
    attack: 0.3,
    release: 0.095,
    beatRelease: 0.1,
    contrast: 1.22,
    blackFloor: 0.11,
    gamma: 1.1,
    highlightKnee: 0.55,
    react: [0.028, 0.08, 0.0, 0.03],
    beatBoost: 0.22,
    bassFlowBoost: 0.16,
    sparkleStrength: 0.0,
    presets: STATION_PRESET_POOLS.pulse,
  },
  groove: {
    label: 'GROOVE',
    defaultMode: 'hybrid',
    hybridGlow: 0.16,
    zenGlow: 0.28,
    asciiFontSize: 12,
    targetFps: 36,
    baseFlow: 0.44,
    cycleMs: 26000,
    blendSec: 5.2,
    beatSyncWaitQuiet: false,
    charset: ' .,:;-~=+*#%@',
    colorMix: 0.7,
    secondaryRGB: [44, 214, 102],
    analysisGain: 0.74,
    analysisEQ: { type: 'highshelf', frequency: 1850, Q: 0.7, gain: -9 },
    bandWeights: { bass: 0.84, mid: 0.14, high: 0.02 },
    kickMix: { sub: 0.95, mid: 0.05 },
    kickSensitivity: 1.1,
    beatFloor: 0.032,
    attack: 0.26,
    release: 0.085,
    beatRelease: 0.09,
    contrast: 1.2,
    blackFloor: 0.11,
    gamma: 1.1,
    highlightKnee: 0.55,
    react: [0.019, 0.11, 0.008, 0.05],
    beatBoost: 0.19,
    bassFlowBoost: 0.14,
    sparkleStrength: 0.0,
    presets: STATION_PRESET_POOLS.groove,
  },
  fuzz: {
    label: 'FUZZ',
    defaultMode: 'hybrid',
    hybridGlow: 0.16,
    zenGlow: 0.28,
    asciiFontSize: 12.5,
    targetFps: 36,
    baseFlow: 0.44,
    cycleMs: 26000,
    blendSec: 5.6,
    beatSyncWaitQuiet: false,
    charset: " .,:;'~^*oO8@",
    colorMix: 0.74,
    secondaryRGB: [224, 62, 168],
    analysisGain: 0.72,
    analysisEQ: { type: 'highshelf', frequency: 1900, Q: 0.7, gain: -9 },
    bandWeights: { bass: 0.78, mid: 0.18, high: 0.04 },
    kickMix: { sub: 0.92, mid: 0.08 },
    kickSensitivity: 1.08,
    beatFloor: 0.034,
    attack: 0.25,
    release: 0.085,
    beatRelease: 0.09,
    contrast: 1.2,
    blackFloor: 0.11,
    gamma: 1.08,
    highlightKnee: 0.54,
    react: [0.016, 0.10, 0.004, 0.05],
    beatBoost: 0.18,
    bassFlowBoost: 0.12,
    sparkleStrength: 0.0,
    presets: STATION_PRESET_POOLS.fuzz,
  },
  nocturne: {
    label: 'NOCTURNE',
    defaultMode: 'hybrid',
    hybridGlow: 0.14,
    zenGlow: 0.24,
    asciiFontSize: 12.5,
    targetFps: 36,
    baseFlow: 0.38,
    cycleMs: 28000,
    blendSec: 6.2,
    beatSyncWaitQuiet: true,
    charset: ' .,:;-~=+*#%@',
    colorMix: 0.66,
    secondaryRGB: [158, 92, 255],
    analysisGain: 0.7,
    analysisEQ: { type: 'highshelf', frequency: 1650, Q: 0.7, gain: -11 },
    bandWeights: { bass: 0.84, mid: 0.14, high: 0.02 },
    kickMix: { sub: 0.96, mid: 0.04 },
    kickSensitivity: 1.06,
    beatFloor: 0.032,
    attack: 0.2,
    release: 0.075,
    beatRelease: 0.075,
    contrast: 1.18,
    blackFloor: 0.13,
    gamma: 1.14,
    highlightKnee: 0.6,
    react: [0.006, 0.04, 0.0, 0.09],
    beatBoost: 0.16,
    bassFlowBoost: 0.08,
    sparkleStrength: 0.0,
    presets: STATION_PRESET_POOLS.nocturne,
  },
};

const DEFAULT_VISUAL_PROFILE = {
  label: 'DEFAULT',
  defaultMode: 'ascii',
  hybridGlow: 0.14,
  zenGlow: 0.24,
  asciiFontSize: 12.5,
  targetFps: 36,
  baseFlow: 0.45,
  cycleMs: 24000,
  blendSec: 4.8,
  beatSyncWaitQuiet: false,
  charset: FALLBACK_CHARSET,
  colorMix: 0.68,
  secondaryRGB: [180, 220, 255],
  analysisGain: 0.72,
  analysisEQ: { type: 'highshelf', frequency: 1900, Q: 0.7, gain: -9 },
  bandWeights: { bass: 0.82, mid: 0.16, high: 0.02 },
  kickMix: { sub: 0.95, mid: 0.05 },
  kickSensitivity: 1.1,
  beatFloor: 0.034,
  attack: 0.26,
  release: 0.085,
  beatRelease: 0.09,
  contrast: 1.22,
  blackFloor: 0.115,
  gamma: 1.1,
  highlightKnee: 0.56,
  react: [0.02, 0.08, 0.0, 0.04],
  beatBoost: 0.19,
  bassFlowBoost: 0.12,
  sparkleStrength: 0.0,
  presets: [],
};

export function getStationVisualProfile(slug) {
  const key = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
  return STATION_VISUAL_PROFILES[key] || DEFAULT_VISUAL_PROFILE;
}

function isPresetSafe(preset, name) {
  if (name && BLOCKED_PRESETS.has(name)) return false;
  if (!preset || !Object.prototype.hasOwnProperty.call(preset, 'init_eqs_eel')) return false;
  const b = preset.baseVals || {};
  if (Number(b.invert || 0) >= 1) return false;
  if (Number(b.solarize || 0) >= 1) return false;
  if (Number(b.brighten || 0) >= 1) return false;
  if (Number(b.gammaadj ?? 1) > 2.05) return false;
  const eelSrc = `${preset.init_eqs_eel || ''}\n${preset.frame_eqs_eel || ''}`;
  if (/\b(?:invert|solarize|brighten)\s*=/.test(eelSrc)) return false;
  const shaderLen = (preset.warp ? preset.warp.length : 0) + (preset.comp ? preset.comp.length : 0);
  if (shaderLen > MAX_PRESET_SHADER_CHARS) return false;
  const shaderSrc = `${preset.warp || ''}\n${preset.comp || ''}`;
  const samplers = shaderSrc.match(/sampler_[A-Za-z0-9_]+/g);
  if (samplers) {
    for (const s of samplers) {
      if (!BUILTIN_SAMPLERS.has(s)) return false;
    }
  }
  return true;
}

function smoothstep01(t) {
  const x = t < 0 ? 0 : t > 1 ? 1 : t;
  return x * x * (3 - 2 * x);
}

function parseHexColor(hex) {
  const s = (hex || '').trim().replace(/^#/, '');
  if (s.length === 3) {
    return [
      parseInt(s[0] + s[0], 16) || 0,
      parseInt(s[1] + s[1], 16) || 0,
      parseInt(s[2] + s[2], 16) || 0,
    ];
  }
  if (s.length >= 6) {
    const r = parseInt(s.slice(0, 2), 16);
    const g = parseInt(s.slice(2, 4), 16);
    const b = parseInt(s.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [r, g, b];
    }
  }
  return [255, 42, 42];
}

function wrapBannerText(text, maxChars, maxLines = 2) {
  const clean = (text || '').trim().replace(/\s+/g, ' ');
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const words = clean.split(' ');
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
      if (lines.length === maxLines) break;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  return lines;
}

function shuffleArray(arr) {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function computePartyPresetSlot(serverWallMs, cycleMs) {
  const c = Math.max(8000, Number(cycleMs) || 18000);
  return Math.floor(serverWallMs / c);
}

export function pickPartyPresetIndex(slug, slot, poolLen) {
  if (poolLen <= 1) return 0;
  const key = slug || 'default';
  let idx = fnv1a32(`${key}:${slot}`) % poolLen;
  const prevIdx = fnv1a32(`${key}:${slot - 1}`) % poolLen;
  if (idx === prevIdx) {
    idx = (idx + 1) % poolLen;
  }
  return idx;
}

export function createVisualizer({
  canvasEl,
  asciiEl,
  edgeLeftEl,
  edgeRightEl,
  titleCardEl,
  titleCardStationEl,
  titleCardArtistEl,
  titleCardTrackEl,
  onRendererStateChange,
  onDiagnostics,
}) {
  const ctx = canvasEl ? canvasEl.getContext('2d') : null;
  const asciiRenderer = createAsciiRenderer(asciiEl);

  const bannerCanvas = document.createElement('canvas');
  const bannerCtx = bannerCanvas.getContext('2d');

  const touchDevice = isTouchDevice();

  // Playback, mode & station profile state
  let enabled = false;
  let active = false;
  let configuredMode = 'auto'; // 'auto' | 'ascii' | 'hybrid' | 'fluid'
  let flowSpeed = 1.0;
  let hybridGlowOverride = null;
  let asciiResolutionOverride = null;
  let asciiContours = false;
  let asciiEdgeText = '│░▒▓█▓▒░│';
  let titleCardEnabled = true;
  let userCustomCharset = '';

  let activeStationSlug = '';
  let activeProfile = DEFAULT_VISUAL_PROFILE;
  let lastAppliedBodyMode = '';
  let currentGlow = DEFAULT_VISUAL_PROFILE.hybridGlow;
  let lastCssGlow = -1;
  let lastFrameTimeMs = 0;

  // Web Audio graph & zero-allocation rolling AGC + raw kick-onset beat detector
  let audioCtx = null;
  let analyser = null;
  let sourceNode = null;
  let analysisNode = null;
  let freqData = null;
  let bassBinStart = 1;
  let subBassBinEnd = 3;
  let bassBinEnd = 4;
  let midBinEnd = 24;
  let highBinEnd = 96;

  let agcBassFloor = 0.04;
  let agcBassPeak = 0.45;
  let agcMidFloor = 0.03;
  let agcMidPeak = 0.38;
  let agcHighFloor = 0.02;
  let agcHighPeak = 0.3;
  const agcScratch = new Float32Array(9);

  let prevKickRaw = 0;
  let shortKickAvg = 0.1;
  let kickPeakTrack = 0.08;

  let sBass = 0;
  let sMid = 0;
  let sHigh = 0;
  let sEnergy = 0;
  let beatFlux = 0;
  let peaks = [];

  // Butterchurn WASM lifecycle & monotonic preset-cycle state (zero setInterval)
  let bcModulePromise = null;
  let bcInitPromise = null;
  let bcInitAudioCtx = null;
  let bcInitToken = 0;
  let bcViz = null;
  let bcBoundAudioCtx = null;
  let bcConnectedTapNode = null;
  let bcReady = false;
  let bcContextLost = false;
  let bcPermanentFallback = false;
  let fallbackReason = '';
  let initFailures = 0;
  let consecutiveRenderErrors = 0;
  let bcContextLostHandler = null;
  let bcContextRestoredHandler = null;

  let presetMap = null;
  let safePresetNames = [];
  const sessionBlacklist = new Set();
  const stationDecks = new Map();
  let currentPresetName = '';
  let currentDeckPos = 0;
  let currentDeckSize = 0;

  let presetLoading = false;
  let queuedSwap = null; // { blendSec, partySlot? }
  let pendingSwap = null; // { blendSec, deadlineMs, waitQuiet }
  let nextSwapDueMs = 0;
  let lastPresetChangeMs = 0;
  let lastBcRenderMs = 0;

  // Party Mode deterministic server-epoch preset scheduling
  let partyServerWallClock = null;
  let lastPartySlot = null;
  let lastPartyStation = '';

  // Live diagnostics
  let fpsSmooth = 28;
  let lastDiagEmitMs = 0;

  // Dimensions & styling
  let themeColor = '#ff2a2a';
  let themeRGB = [255, 42, 42];
  let bgColor = '#000000';
  let bgRGB = [0, 0, 0];
  let fontFamily = 'monospace';
  let viewW = 1;
  let viewH = 1;
  let vizW = 640;
  let vizH = 360;
  let dpr = 1;
  let rafId = null;
  let idlePhase = 0;
  let titleCardTimer = null;
  let lastTrackKey = '';

  // In-visualization giant ASCII track banner state
  let bannerPrimary = '';
  let bannerSecondary = '';
  let bannerStartMs = 0;
  let bannerCacheKey = '';

  function isNarrowViewport() {
    return viewW <= 768;
  }

  function isNarrowOrTouch() {
    return viewW <= 768 || touchDevice;
  }

  function getCycleMs() {
    return Math.max(8000, Number(activeProfile.cycleMs) || 18000);
  }

  function resolveEffectiveMode() {
    if (!enabled) return 'off';
    if (configuredMode === 'auto') {
      const profileMode = activeProfile.defaultMode || 'ascii';
      if (profileMode === 'hybrid' && isNarrowOrTouch()) {
        return 'ascii';
      }
      return profileMode;
    }
    return configuredMode;
  }

  function resolveEffectiveHybridGlow() {
    if (typeof hybridGlowOverride === 'number' && Number.isFinite(hybridGlowOverride)) {
      return Math.max(0, Math.min(0.5, hybridGlowOverride));
    }
    return Math.max(0, Math.min(0.5, Number(activeProfile.hybridGlow) || 0.18));
  }

  function resolveEffectiveZenGlow() {
    const base = resolveEffectiveHybridGlow();
    if (typeof hybridGlowOverride === 'number' && Number.isFinite(hybridGlowOverride)) {
      return Math.min(0.5, base + 0.12);
    }
    return Math.max(base, Math.min(0.5, Number(activeProfile.zenGlow) || base));
  }

  function resolveTargetHybridGlow() {
    return document.body.classList.contains('zen-active')
      ? resolveEffectiveZenGlow()
      : resolveEffectiveHybridGlow();
  }

  function resolveEffectiveAsciiFontSize() {
    if (typeof asciiResolutionOverride === 'number' && Number.isFinite(asciiResolutionOverride)) {
      return Math.max(6, Math.min(32, asciiResolutionOverride));
    }
    if (isNarrowViewport()) {
      return 12;
    }
    return Math.max(6, Math.min(32, Number(activeProfile.asciiFontSize) || 12.5));
  }

  function resolveEffectiveFlowSpeed() {
    const base = Number(activeProfile.baseFlow) || 0.45;
    // Smooth perceptual curve keeps low/mid/high Flow Speed hypnotic without erratic speed jumps
    const curved = Math.pow(Math.max(0.4, Math.min(1.8, flowSpeed)), 0.92);
    return Math.max(0.16, Math.min(1.15, base * curved));
  }

  function resolveRenderTargetFps() {
    // Strictly decoupled from flowSpeed so motion stays silky at >= 30 FPS on mobile & PC
    if (isNarrowOrTouch()) {
      return 32;
    }
    return Math.max(32, Number(activeProfile.targetFps) || 36);
  }

  function getRawActiveCharset() {
    if (userCustomCharset && userCustomCharset.length > 0) {
      return userCustomCharset;
    }
    return activeProfile.charset || FALLBACK_CHARSET;
  }

  function syncBodyModeClasses({ snapGlow = false } = {}) {
    const eff = resolveEffectiveMode();
    if (snapGlow) {
      currentGlow = resolveTargetHybridGlow();
    }
    const glowCss = Math.round(currentGlow * 100) / 100;
    if (Math.abs(glowCss - lastCssGlow) >= 0.005) {
      document.documentElement.style.setProperty('--hybrid-glow', glowCss.toFixed(2));
      lastCssGlow = glowCss;
    }
    if (lastAppliedBodyMode !== eff) {
      document.body.classList.remove('viz-mode-off', 'viz-mode-ascii', 'viz-mode-hybrid', 'viz-mode-fluid');
      document.body.classList.add(`viz-mode-${eff}`);
      lastAppliedBodyMode = eff;
    }
    if (asciiEl) {
      asciiEl.hidden = eff === 'off' || eff === 'fluid';
    }
  }

  function isButterchurnActive() {
    return Boolean(bcReady && bcViz && !bcContextLost && !bcPermanentFallback);
  }

  function resolveEngineTag() {
    if (!enabled) return 'off';
    if (isButterchurnActive()) return 'butterchurn';
    if (bcPermanentFallback || bcContextLost) return 'fallback';
    return 'loading';
  }

  function getPartyWallMs() {
    if (typeof partyServerWallClock !== 'function') return null;
    const ms = partyServerWallClock();
    return typeof ms === 'number' && Number.isFinite(ms) ? ms : null;
  }

  function computeNextSwapSec(nowMs) {
    if (!isButterchurnActive()) return null;
    if (partyServerWallClock) {
      const srvWallMs = getPartyWallMs();
      if (srvWallMs !== null) {
        const cycleMs = getCycleMs();
        const slot = computePartyPresetSlot(srvWallMs, cycleMs);
        return Math.max(0, Math.ceil(((slot + 1) * cycleMs - srvWallMs) / 1000));
      }
      return null;
    }
    if (presetLoading || pendingSwap) return 0;
    if (nextSwapDueMs <= 0) return Math.ceil(getCycleMs() / 1000);
    return Math.max(0, Math.ceil((nextSwapDueMs - nowMs) / 1000));
  }

  function buildRendererStateSnapshot() {
    const eff = resolveEffectiveMode();
    const activeDeck = stationDecks.get(activeStationSlug || 'default');
    const deckSize = currentDeckSize || (activeDeck ? activeDeck.queue.length : (activeProfile.presets || []).length);
    const engine = resolveEngineTag();
    return {
      engine,
      mode: engine === 'butterchurn' ? 'butterchurn-wasm' : engine === 'fallback' ? '2d-fallback' : engine === 'loading' ? '2d-loading' : 'off',
      fallbackReason: engine === 'fallback' ? fallbackReason || 'Unknown WebGL/WASM failure' : '',
      asciiBackend: asciiRenderer.getBackend(),
      flowSpeed,
      effectiveFlowSpeed: Math.round(resolveEffectiveFlowSpeed() * 1000) / 1000,
      effectiveMode: eff,
      configuredMode,
      stationSlug: activeStationSlug || 'default',
      profileLabel: activeProfile.label,
      profileMode: activeProfile.defaultMode,
      targetFps: resolveRenderTargetFps(),
      cycleSec: Math.round(getCycleMs() / 1000),
      blendSec: Number(activeProfile.blendSec) || 3.0,
      hybridGlow: resolveEffectiveHybridGlow(),
      zenGlow: resolveEffectiveZenGlow(),
      currentGlow,
      asciiFontSize: resolveEffectiveAsciiFontSize(),
      poolSize: deckSize,
      deckPos: currentDeckPos,
      deckSize,
      nextSwapSec: computeNextSwapSec(performance.now()),
      presetName: currentPresetName,
      partySync: Boolean(partyServerWallClock),
      partySlot: lastPartySlot,
      fps: Math.round(fpsSmooth),
      asciiFilter: eff === 'ascii' || eff === 'hybrid',
      effectiveCharset: getRawActiveCharset(),
    };
  }

  function notifyRendererState() {
    if (!onRendererStateChange) return;
    onRendererStateChange(buildRendererStateSnapshot());
  }

  function refreshColors() {
    const styles = window.getComputedStyle(document.documentElement);
    themeColor = (styles.getPropertyValue('--theme-color') || '#ff2a2a').trim();
    themeRGB = parseHexColor(themeColor);
    bgColor = (styles.getPropertyValue('--bg-color') || '#000000').trim();
    bgRGB = parseHexColor(bgColor);
    const f = (styles.getPropertyValue('--font-mono') || 'monospace').trim();
    if (f) fontFamily = f;
  }

  function computeVizDimensions() {
    const mobile = isNarrowOrTouch();
    const eff = resolveEffectiveMode();
    // ASCII/Hybrid samples 1 pixel per 12px cell (~54x66 on mobile, ~260x85 on 1080p),
    // so 240x320 (mobile) / 480x270 (desktop) gives >2x supersampling at 2-3x faster GPU frame times (>=30 FPS).
    const maxW = mobile ? 240 : eff === 'fluid' ? 854 : 480;
    const maxH = mobile ? 320 : eff === 'fluid' ? 480 : 270;
    const scale = Math.min(1, maxW / Math.max(1, viewW), maxH / Math.max(1, viewH));
    vizW = Math.max(180, Math.round(viewW * scale));
    vizH = Math.max(160, Math.round(viewH * scale));
  }

  function syncCanvasModeSize() {
    if (!canvasEl || !ctx) return;
    if (isButterchurnActive()) {
      if (canvasEl.width !== vizW || canvasEl.height !== vizH) {
        canvasEl.width = vizW;
        canvasEl.height = vizH;
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      try {
        bcViz.setRendererSize(vizW, vizH);
      } catch (_) {
        // Ignore transient resize error
      }
    } else {
      const targetW = Math.max(1, Math.floor(viewW * Math.min(dpr, 1.25)));
      const targetH = Math.max(1, Math.floor(viewH * Math.min(dpr, 1.25)));
      if (canvasEl.width !== targetW || canvasEl.height !== targetH) {
        canvasEl.width = targetW;
        canvasEl.height = targetH;
      }
      ctx.setTransform(targetW / viewW, 0, 0, targetH / viewH, 0, 0);
    }
  }

  function renderEdgeOverlays() {
    const eff = resolveEffectiveMode();
    const show = Boolean(asciiContours) && (eff === 'ascii' || eff === 'hybrid');
    if (edgeLeftEl) edgeLeftEl.hidden = !show;
    if (edgeRightEl) edgeRightEl.hidden = !show;
    if (!show) return;

    const pattern = (asciiEdgeText && asciiEdgeText.trim()) || '│░▒▓█▓▒░│';
    const lineH = 16;
    const rows = Math.max(12, Math.ceil(viewH / lineH) + 2);
    const chars = Array.from(pattern);

    const lines = new Array(rows);
    for (let i = 0; i < rows; i++) {
      if (chars.length <= 4) {
        lines[i] = pattern;
      } else {
        const ch = chars[i % chars.length];
        const next = chars[(i + 1) % chars.length];
        lines[i] = `${ch}${next}`;
      }
    }
    const leftText = lines.join('\n');
    const rightLines = lines.map((l) => Array.from(l).reverse().join(''));
    const rightText = rightLines.join('\n');

    if (edgeLeftEl) edgeLeftEl.textContent = leftText;
    if (edgeRightEl) edgeRightEl.textContent = rightText;
  }

  function clearVisuals() {
    refreshColors();
    if (ctx && canvasEl) {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = bgColor;
      ctx.fillRect(0, 0, canvasEl.width, canvasEl.height);
      ctx.restore();
    }
    asciiRenderer.clear();
    syncBodyModeClasses();
  }

  function resize() {
    // 1:1 CSS-pixel backing store sampling from the 2x supersampled glyph atlas keeps 12px glyphs
    // razor-sharp while cutting fragment fillrate by >55% on HiDPI laptops and mobile screens.
    dpr = 1.0;
    viewW = Math.max(1, (canvasEl && canvasEl.clientWidth) || window.innerWidth);
    viewH = Math.max(1, (canvasEl && canvasEl.clientHeight) || window.innerHeight);

    syncBodyModeClasses();
    computeVizDimensions();
    syncCanvasModeSize();
    asciiRenderer.resize(Math.max(1, Math.round(viewW * dpr)), Math.max(1, Math.round(viewH * dpr)));

    renderEdgeOverlays();
    notifyRendererState();

    if (!enabled || !active) {
      clearVisuals();
    }
  }

  // --- Per-Station Fisher-Yates Full-Deck Shuffle (random start, 5-preset reshuffle guard) ---

  function getStationSafePool(slug) {
    if (!presetMap || safePresetNames.length === 0) return [];
    const profile = getStationVisualProfile(slug);
    const curated = (profile.presets || []).filter(
      (name) =>
        !sessionBlacklist.has(name) &&
        Object.prototype.hasOwnProperty.call(presetMap, name) &&
        isPresetSafe(presetMap[name], name),
    );
    if (curated.length >= 4) return curated;
    return safePresetNames.filter((name) => !sessionBlacklist.has(name));
  }

  function buildShuffledDeck(pool, lastPlayed) {
    if (pool.length <= 1) return pool.slice();
    const recent = new Set(Array.isArray(lastPlayed) ? lastPlayed.slice(-RESHUFFLE_TAIL_GUARD) : []);
    if (recent.size === 0 || pool.length <= recent.size + 1) {
      const shuffled = shuffleArray(pool);
      // At minimum avoid immediate repeat of the most recently played preset
      const last = Array.isArray(lastPlayed) && lastPlayed.length > 0 ? lastPlayed[lastPlayed.length - 1] : '';
      if (last && shuffled[0] === last && shuffled.length > 1) {
        const swapIdx = 1 + Math.floor(Math.random() * (shuffled.length - 1));
        const tmp = shuffled[0];
        shuffled[0] = shuffled[swapIdx];
        shuffled[swapIdx] = tmp;
      }
      return shuffled;
    }

    // Guarantee none of the last 5 played presets appear in the opening 5 slots after reshuffle
    const fresh = shuffleArray(pool.filter((name) => !recent.has(name)));
    const guardHeadCount = Math.min(RESHUFFLE_TAIL_GUARD, fresh.length);
    const head = fresh.slice(0, guardHeadCount);
    const tail = shuffleArray(fresh.slice(guardHeadCount).concat(pool.filter((name) => recent.has(name))));
    return head.concat(tail);
  }

  function getStationDeck(slug) {
    const key = slug || 'default';
    let deck = stationDecks.get(key);
    if (!deck) {
      const pool = getStationSafePool(slug);
      deck = {
        queue: buildShuffledDeck(pool, []),
        index: 0,
        lastPlayed: [],
      };
      stationDecks.set(key, deck);
    }
    return deck;
  }

  function recordStationPlayed(slug, name) {
    if (!name) return;
    const deck = getStationDeck(slug);
    deck.lastPlayed.push(name);
    if (deck.lastPlayed.length > RESHUFFLE_TAIL_GUARD) {
      deck.lastPlayed.shift();
    }
  }

  // --- Butterchurn WASM Lifecycle & Context-Loss Recovery ---

  function detachContextListeners(viz) {
    if (!viz || !viz.internalCanvas) return;
    if (bcContextLostHandler) {
      viz.internalCanvas.removeEventListener('webglcontextlost', bcContextLostHandler, false);
      bcContextLostHandler = null;
    }
    if (bcContextRestoredHandler) {
      viz.internalCanvas.removeEventListener('webglcontextrestored', bcContextRestoredHandler, false);
      bcContextRestoredHandler = null;
    }
  }

  function teardownButterchurn({ preserveFallback = false } = {}) {
    bcInitToken += 1;
    bcInitPromise = null;
    bcInitAudioCtx = null;
    pendingSwap = null;
    queuedSwap = null;
    nextSwapDueMs = 0;
    lastPartySlot = null;
    lastPartyStation = '';

    if (bcViz) {
      detachContextListeners(bcViz);
      if (bcConnectedTapNode && typeof bcViz.disconnectAudio === 'function') {
        try {
          bcViz.disconnectAudio(bcConnectedTapNode);
        } catch (_) {
          // Ignore disconnect errors if audio node was already detached
        }
      }
      bcConnectedTapNode = null;
      try {
        if (typeof bcViz.loseGLContext === 'function') {
          bcViz.loseGLContext();
        }
      } catch (_) {
        // Ignore cleanup errors on already-lost contexts
      }
      bcViz = null;
    }

    bcBoundAudioCtx = null;
    bcConnectedTapNode = null;
    bcReady = false;
    bcContextLost = false;
    presetLoading = false;
    currentPresetName = '';
    currentDeckPos = 0;
    currentDeckSize = 0;
    consecutiveRenderErrors = 0;
    if (!preserveFallback) {
      bcPermanentFallback = false;
      fallbackReason = '';
    }
    syncCanvasModeSize();
    notifyRendererState();
  }

  async function loadButterchurnModules() {
    if (!bcModulePromise) {
      bcModulePromise = Promise.all([
        import('../vendor/isSupported.min.js'),
        import('../vendor/butterchurn.min.js'),
        import('../vendor/butterchurn-presets.min.js'),
      ]).then(([supMod, bcMod, presetsMod]) => {
        const isSupported = supMod && typeof supMod.default === 'function' ? supMod.default : () => false;
        const butterchurn = (bcMod && bcMod.default) || bcMod;
        const presets =
          presetsMod && typeof presetsMod.getPresets === 'function'
            ? presetsMod.getPresets()
            : presetsMod && presetsMod.default && typeof presetsMod.default.getPresets === 'function'
              ? presetsMod.default.getPresets()
              : {};
        return { isSupported, butterchurn, presets };
      });
    }
    return bcModulePromise;
  }

  async function loadNextPreset(blendTime) {
    if (!bcViz || !presetMap || bcContextLost) return false;
    if (presetLoading) {
      const b = typeof blendTime === 'number' && Number.isFinite(blendTime) ? blendTime : activeProfile.blendSec || 3.0;
      queuedSwap = { blendSec: b };
      return false;
    }

    const slug = activeStationSlug;
    const pool = getStationSafePool(slug);
    if (pool.length === 0) return false;

    const deck = getStationDeck(slug);
    if (deck.queue.length === 0 || deck.index >= deck.queue.length) {
      deck.queue = buildShuffledDeck(pool, deck.lastPlayed);
      deck.index = 0;
    }
    if (deck.queue.length === 0) return false;

    presetLoading = true;
    const blend = typeof blendTime === 'number' && Number.isFinite(blendTime) ? Math.max(0, blendTime) : activeProfile.blendSec || 3.0;
    const token = bcInitToken;
    const maxTries = Math.max(8, deck.queue.length);

    try {
      for (let tries = 0; tries < maxTries; tries++) {
        if (token !== bcInitToken || !bcViz || bcContextLost) return false;
        if (deck.index >= deck.queue.length) {
          const freshPool = getStationSafePool(slug);
          if (freshPool.length === 0) return false;
          deck.queue = buildShuffledDeck(freshPool, deck.lastPlayed);
          deck.index = 0;
        }
        const pos = deck.index;
        const name = deck.queue[pos];
        deck.index += 1;

        if (sessionBlacklist.has(name)) continue;
        if (deck.queue.length > 1 && name === currentPresetName && tries < deck.queue.length) {
          continue;
        }
        const preset = presetMap[name];
        if (!isPresetSafe(preset, name)) {
          sessionBlacklist.add(name);
          continue;
        }

        try {
          const scaledBlend = blend > 0 ? blend * resolveEffectiveFlowSpeed() : 0;
          await bcViz.loadPreset(preset, scaledBlend);
          if (token !== bcInitToken || !bcViz) return false;
          currentPresetName = name;
          currentDeckPos = pos + 1;
          currentDeckSize = deck.queue.length;
          recordStationPlayed(slug, name);
          const now = performance.now();
          lastPresetChangeMs = now;
          nextSwapDueMs = now + getCycleMs();
          pendingSwap = null;
          notifyRendererState();
          return true;
        } catch (err) {
          sessionBlacklist.add(name);
          if (typeof console !== 'undefined' && console.warn) {
            console.warn('[visualizer] Blacklisting preset after loadPreset failure:', name, err && err.message ? err.message : err);
          }
        }
      }
      return false;
    } finally {
      presetLoading = false;
      if (queuedSwap && token === bcInitToken && bcViz && bcReady && !bcContextLost) {
        const next = queuedSwap;
        queuedSwap = null;
        if (typeof next.partySlot === 'number') {
          loadPartyPresetForSlot(next.partySlot, next.blendSec);
        } else {
          loadNextPreset(next.blendSec);
        }
      }
    }
  }

  async function loadPartyPresetForSlot(slot, blendTime) {
    if (!bcViz || !presetMap || bcContextLost) return false;
    const blend =
      typeof blendTime === 'number' && Number.isFinite(blendTime) ? Math.max(0, blendTime) : activeProfile.blendSec || 3.0;
    if (presetLoading) {
      queuedSwap = { blendSec: blend, partySlot: slot };
      return false;
    }

    const slug = activeStationSlug;
    const pool = getStationSafePool(slug);
    if (pool.length === 0) return false;

    const baseIdx = pickPartyPresetIndex(slug, slot, pool.length);
    presetLoading = true;
    const token = bcInitToken;

    try {
      for (let offset = 0; offset < pool.length; offset++) {
        if (token !== bcInitToken || !bcViz || bcContextLost) return false;
        const idx = (baseIdx + offset) % pool.length;
        const name = pool[idx];
        if (sessionBlacklist.has(name)) continue;
        const preset = presetMap[name];
        if (!isPresetSafe(preset, name)) {
          sessionBlacklist.add(name);
          continue;
        }
        try {
          if (name !== currentPresetName) {
            const scaledBlend = blend > 0 ? blend * resolveEffectiveFlowSpeed() : 0;
            await bcViz.loadPreset(preset, scaledBlend);
            if (token !== bcInitToken || !bcViz) return false;
          }
          currentPresetName = name;
          currentDeckPos = idx + 1;
          currentDeckSize = pool.length;
          lastPartySlot = slot;
          lastPartyStation = slug;
          lastPresetChangeMs = performance.now();
          pendingSwap = null;
          notifyRendererState();
          return true;
        } catch (err) {
          sessionBlacklist.add(name);
          if (typeof console !== 'undefined' && console.warn) {
            console.warn('[visualizer] Blacklisting preset after party loadPreset failure:', name, err && err.message ? err.message : err);
          }
        }
      }
      return false;
    } finally {
      presetLoading = false;
      if (queuedSwap && token === bcInitToken && bcViz && bcReady && !bcContextLost) {
        const next = queuedSwap;
        queuedSwap = null;
        if (typeof next.partySlot === 'number') {
          loadPartyPresetForSlot(next.partySlot, next.blendSec);
        } else {
          loadNextPreset(next.blendSec);
        }
      }
    }
  }

  function reinitButterchurn() {
    if (!enabled || !audioCtx || bcPermanentFallback) return;
    teardownButterchurn();
    ensureButterchurn();
  }

  function ensureButterchurn() {
    if (!enabled || bcPermanentFallback || !audioCtx || !canvasEl) return null;
    if (bcViz && bcBoundAudioCtx === audioCtx && !bcContextLost) return null;
    // Single-flight guard: never tear down an in-progress init for the same AudioContext
    if (bcInitPromise && bcInitAudioCtx === audioCtx) {
      return bcInitPromise;
    }

    teardownButterchurn();
    const token = bcInitToken;
    const targetCtx = audioCtx;
    bcInitAudioCtx = targetCtx;

    bcInitPromise = (async () => {
      try {
        if (typeof WebAssembly !== 'object') {
          throw new Error('WebAssembly unsupported');
        }
        const { isSupported, butterchurn, presets } = await loadButterchurnModules();
        if (token !== bcInitToken || !enabled || audioCtx !== targetCtx) return;

        if (!isSupported()) {
          throw new Error('WebGL2/WebAudio unsupported');
        }

        presetMap = presets;
        safePresetNames = Object.keys(presets).filter((k) => isPresetSafe(presets[k], k));
        if (safePresetNames.length === 0) {
          throw new Error('No safe WASM presets in bundle');
        }
        getStationDeck(activeStationSlug);

        computeVizDimensions();
        canvasEl.width = vizW;
        canvasEl.height = vizH;
        if (ctx) ctx.setTransform(1, 0, 0, 1, 0, 0);

        const mobile = isNarrowOrTouch();
        const viz = butterchurn.createVisualizer(targetCtx, canvasEl, {
          width: vizW,
          height: vizH,
          meshWidth: mobile ? 20 : 32,
          meshHeight: mobile ? 16 : 24,
          pixelRatio: 1,
          textureRatio: 1,
          outputFXAA: false,
          onlyUseWASM: true,
        });

        if (!viz || !viz.gl) {
          throw new Error('Butterchurn WebGL2 context creation failed');
        }

        const tapNode = analysisNode || sourceNode || analyser;
        if (tapNode) {
          viz.connectAudio(tapNode);
          bcConnectedTapNode = tapNode;
        } else {
          bcConnectedTapNode = null;
        }

        if (viz.internalCanvas && typeof viz.internalCanvas.addEventListener === 'function') {
          bcContextLostHandler = (ev) => {
            if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
            if (viz !== bcViz) return;
            bcContextLost = true;
            fallbackReason = 'WebGL2 context lost (awaiting restore)';
            notifyRendererState();
          };
          bcContextRestoredHandler = () => {
            if (viz !== bcViz) return;
            bcContextLost = false;
            fallbackReason = '';
            reinitButterchurn();
          };
          viz.internalCanvas.addEventListener('webglcontextlost', bcContextLostHandler, false);
          viz.internalCanvas.addEventListener('webglcontextrestored', bcContextRestoredHandler, false);
        }

        bcViz = viz;
        bcBoundAudioCtx = targetCtx;
        bcContextLost = false;
        consecutiveRenderErrors = 0;

        const partyWallMs = getPartyWallMs();
        const loaded =
          partyWallMs !== null
            ? await loadPartyPresetForSlot(computePartyPresetSlot(partyWallMs, getCycleMs()), 0.0)
            : await loadNextPreset(0.0);
        if (token !== bcInitToken || !enabled || bcViz !== viz) return;
        if (!loaded) {
          throw new Error('Failed to load initial WASM preset');
        }

        bcReady = true;
        initFailures = 0;
        fallbackReason = '';
        lastBcRenderMs = 0;
        nextSwapDueMs = performance.now() + getCycleMs();
        syncCanvasModeSize();
        notifyRendererState();
      } catch (err) {
        if (token !== bcInitToken) return;
        const msg = err && err.message ? err.message : String(err);
        initFailures += 1;
        fallbackReason = msg;
        if (
          msg === 'WebAssembly unsupported' ||
          msg === 'WebGL2/WebAudio unsupported' ||
          initFailures > MAX_INIT_RETRIES
        ) {
          bcPermanentFallback = true;
        }
        teardownButterchurn({ preserveFallback: true });
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('[visualizer] Butterchurn init failed:', msg);
        }
      } finally {
        if (token === bcInitToken) {
          bcInitPromise = null;
          bcInitAudioCtx = null;
        }
      }
    })();

    return bcInitPromise;
  }

  // --- Zero-Allocation Rolling AGC + Raw Kick-Onset Beat Detector ---

  function recomputeBandBins() {
    if (!analyser || !audioCtx) return;
    const binCount = analyser.frequencyBinCount;
    const hzPerBin = (audioCtx.sampleRate || 44100) / (analyser.fftSize || 512);
    // Focus kick/bass detection strictly on sub-bass / kick (35-130 Hz)
    bassBinStart = Math.max(1, Math.floor(35 / hzPerBin));
    subBassBinEnd = Math.min(binCount - 1, Math.max(bassBinStart + 1, Math.ceil(130 / hzPerBin)));
    bassBinEnd = Math.min(binCount - 1, Math.max(subBassBinEnd + 1, Math.ceil(180 / hzPerBin)));
    midBinEnd = Math.min(binCount - 1, Math.max(bassBinEnd + 1, Math.ceil(1600 / hzPerBin)));
    highBinEnd = Math.min(binCount, Math.max(midBinEnd + 1, Math.ceil(6000 / hzPerBin)));
  }

  function updateBandAgc(raw, floor, peak, minSpan, dt, outBuf, idx) {
    const floorAlpha = raw < floor ? 1 - Math.exp(-dt / 0.38) : 1 - Math.exp(-dt / 3.8);
    const peakAlpha = raw > peak ? 1 - Math.exp(-dt / 0.14) : 1 - Math.exp(-dt / 3.6);
    const nextFloor = floor + (raw - floor) * floorAlpha;
    const nextPeak = Math.max(nextFloor + minSpan, peak + (raw - peak) * peakAlpha);
    const span = Math.max(minSpan, nextPeak - nextFloor * 0.9);
    const agcNorm = Math.max(0, Math.min(1, (raw - nextFloor * 0.9) / span));
    outBuf[idx] = Math.max(0, Math.min(1, agcNorm * 0.72 + raw * 0.28));
    outBuf[idx + 3] = nextFloor;
    outBuf[idx + 6] = nextPeak;
  }

  function updateAudioBands(dtSec) {
    const dt = Math.min(0.05, Math.max(0.004, Number(dtSec) || 0.016));
    if (!analyser || !freqData) {
      const decay = Math.exp(-dt / 0.22);
      const beatDecay = Math.exp(-dt / 0.14);
      sBass *= decay;
      sMid *= decay;
      sHigh *= decay;
      sEnergy *= decay;
      beatFlux *= beatDecay;
      prevKickRaw = 0;
      if (sBass < 0.001) sBass = 0;
      if (sMid < 0.001) sMid = 0;
      if (sHigh < 0.001) sHigh = 0;
      if (sEnergy < 0.001) sEnergy = 0;
      if (beatFlux < 0.001) beatFlux = 0;
      return false;
    }

    analyser.getByteFrequencyData(freqData);

    let subSum = 0;
    let subPeak = 0;
    for (let i = bassBinStart; i < subBassBinEnd; i++) {
      const v = freqData[i];
      subSum += v;
      if (v > subPeak) subPeak = v;
    }
    let bassSum = subSum;
    let bassPeak = subPeak;
    for (let i = subBassBinEnd; i < bassBinEnd; i++) {
      const v = freqData[i];
      bassSum += v;
      if (v > bassPeak) bassPeak = v;
    }
    let midSum = 0;
    for (let i = bassBinEnd; i < midBinEnd; i++) {
      midSum += freqData[i];
    }
    let highSum = 0;
    for (let i = midBinEnd; i < highBinEnd; i++) {
      highSum += freqData[i];
    }

    const subCount = Math.max(1, subBassBinEnd - bassBinStart);
    const bassCount = Math.max(1, bassBinEnd - bassBinStart);
    const midCount = Math.max(1, midBinEnd - bassBinEnd);
    const highCount = Math.max(1, highBinEnd - midBinEnd);

    const rawSubBass = (subSum / (subCount * 255)) * 0.55 + (subPeak / 255) * 0.45;
    const rawBass = (bassSum / (bassCount * 255)) * 0.65 + (bassPeak / 255) * 0.35;
    const rawMid = midSum / (midCount * 255);
    const rawHigh = highSum / (highCount * 255);
    const hasSignal = rawBass > 0.01 || rawMid > 0.01 || rawHigh > 0.01;

    if (!hasSignal) {
      const decay = Math.exp(-dt / 0.24);
      const beatDecay = Math.exp(-dt / 0.14);
      const envRelax = 1 - Math.exp(-dt / 2.0);
      sBass *= decay;
      sMid *= decay;
      sHigh *= decay;
      sEnergy *= decay;
      beatFlux *= beatDecay;
      prevKickRaw *= decay;
      shortKickAvg += (0.05 - shortKickAvg) * envRelax;
      kickPeakTrack += (0.08 - kickPeakTrack) * envRelax;
      agcBassFloor += (0.04 - agcBassFloor) * envRelax;
      agcBassPeak += (0.45 - agcBassPeak) * envRelax;
      agcMidFloor += (0.03 - agcMidFloor) * envRelax;
      agcMidPeak += (0.38 - agcMidPeak) * envRelax;
      agcHighFloor += (0.02 - agcHighFloor) * envRelax;
      agcHighPeak += (0.3 - agcHighPeak) * envRelax;
      if (sBass < 0.001) sBass = 0;
      if (sMid < 0.001) sMid = 0;
      if (sHigh < 0.001) sHigh = 0;
      if (sEnergy < 0.001) sEnergy = 0;
      if (beatFlux < 0.001) beatFlux = 0;
      return false;
    }

    const km = activeProfile.kickMix || DEFAULT_VISUAL_PROFILE.kickMix;
    const kickSens = Number(activeProfile.kickSensitivity) || 1.2;
    const beatFloor = Number(activeProfile.beatFloor) || 0.03;
    const kickRaw = km.sub * rawSubBass + km.mid * rawMid;
    const onset = Math.max(0, kickRaw - prevKickRaw);
    prevKickRaw = kickRaw;

    // Longer averaging window (0.42s) + smooth peak tracking isolates real kick/bass groove without jitter
    const shortAlpha = 1 - Math.exp(-dt / 0.42);
    shortKickAvg += (kickRaw - shortKickAvg) * shortAlpha;
    const deltaAboveAvg = Math.max(0, kickRaw - shortKickAvg * 1.04);
    const rawFlux = (onset * 1.35 + deltaAboveAvg * 1.95) * kickSens;

    const peakAlpha = rawFlux > kickPeakTrack ? 1 - Math.exp(-dt / 0.14) : 1 - Math.exp(-dt / 2.6);
    kickPeakTrack = Math.max(beatFloor, kickPeakTrack + (rawFlux - kickPeakTrack) * peakAlpha);
    const normBeat = Math.max(0, Math.min(1, Math.pow(rawFlux / kickPeakTrack, 0.92)));

    updateBandAgc(rawBass, agcBassFloor, agcBassPeak, 0.07, dt, agcScratch, 0);
    const normBass = agcScratch[0];
    agcBassFloor = agcScratch[3];
    agcBassPeak = agcScratch[6];

    updateBandAgc(rawMid, agcMidFloor, agcMidPeak, 0.06, dt, agcScratch, 1);
    const normMid = agcScratch[1];
    agcMidFloor = agcScratch[4];
    agcMidPeak = agcScratch[7];

    updateBandAgc(rawHigh, agcHighFloor, agcHighPeak, 0.06, dt, agcScratch, 2);
    const normHigh = agcScratch[2];
    agcHighFloor = agcScratch[5];
    agcHighPeak = agcScratch[8];

    const frames60 = Math.min(3.0, Math.max(0.25, dt * 60));
    const atk = 1 - Math.pow(1 - Math.min(0.6, activeProfile.attack || 0.36), frames60);
    const rel = 1 - Math.pow(1 - Math.min(0.25, activeProfile.release || 0.1), frames60);

    sBass += (normBass > sBass ? atk : rel) * (normBass - sBass);
    sMid += (normMid > sMid ? atk * 0.65 : rel) * (normMid - sMid);
    sHigh += (normHigh > sHigh ? atk * 0.4 : rel) * (normHigh - sHigh);

    const w = activeProfile.bandWeights || DEFAULT_VISUAL_PROFILE.bandWeights;
    sEnergy = Math.max(0, Math.min(1, w.bass * sBass + w.mid * sMid + w.high * sHigh));

    const beatAtk = 1 - Math.pow(1 - 0.44, frames60);
    const beatRel = 1 - Math.pow(1 - Math.min(0.18, activeProfile.beatRelease || 0.09), frames60);
    beatFlux += (normBeat > beatFlux ? beatAtk : beatRel) * (normBeat - beatFlux);

    return true;
  }

  // --- Emergency 2D Fallback (ONLY if browser genuinely lacks WebGL2/WASM) ---

  function drawFallback2D(hasSignal) {
    if (!ctx || !canvasEl) return;
    ctx.setTransform(canvasEl.width / viewW, 0, 0, canvasEl.height / viewH, 0, 0);
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, viewW, viewH);

    const barCount = Math.max(24, Math.min(56, Math.floor(viewW / 24)));
    if (peaks.length !== barCount) {
      peaks = new Array(barCount).fill(0);
    }

    const padX = Math.max(24, viewW * 0.14);
    const usableW = Math.max(120, viewW - padX * 2);
    const barStep = usableW / barCount;
    const barW = Math.max(3, Math.floor(barStep * 0.62));
    const maxBarH = Math.max(80, viewH * 0.42);
    const baseY = Math.floor(viewH * 0.72);

    if (hasSignal && analyser && freqData) {
      const binLimit = Math.min(freqData.length, Math.max(barCount, Math.floor(freqData.length * 0.72)));
      for (let i = 0; i < barCount; i++) {
        const bin = Math.min(binLimit - 1, Math.floor((i / barCount) * binLimit));
        const barH = (freqData[bin] / 255) * maxBarH;
        peaks[i] = barH > peaks[i] ? barH : Math.max(0, peaks[i] - 1.5);
        const x = Math.floor(padX + i * barStep);
        const hue = (i / barCount) * 260 + idlePhase * 18;
        ctx.fillStyle = `hsl(${hue % 360}, 78%, 56%)`;
        ctx.globalAlpha = 0.65 + beatFlux * 0.2;
        ctx.fillRect(x, Math.floor(baseY - barH), barW, Math.floor(barH));
        if (peaks[i] > 2) {
          ctx.fillStyle = themeColor;
          ctx.globalAlpha = 0.9;
          ctx.fillRect(x, Math.floor(baseY - peaks[i] - 3), barW, 2);
        }
      }
      idlePhase += 0.015 + sEnergy * 0.025;
    } else {
      idlePhase += 0.024;
      const midY = Math.floor(viewH * 0.5);
      ctx.strokeStyle = themeColor;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let x = padX; x <= padX + usableW; x += 8) {
        const t = (x - padX) / usableW;
        const y = midY + Math.sin(t * 8 + idlePhase) * 42 * Math.sin(t * Math.PI);
        if (x === padX) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  // --- Desktop In-Visualization Giant ASCII Track Banner ---

  function getBannerAlpha() {
    if (!titleCardEnabled || isNarrowViewport() || !bannerStartMs || (!bannerPrimary && !bannerSecondary)) return 0;
    const elapsed = performance.now() - bannerStartMs;
    if (elapsed < 0 || elapsed >= ASCII_BANNER_TOTAL_MS) return 0;
    if (elapsed < ASCII_BANNER_FADE_IN_MS) {
      return smoothstep01(elapsed / ASCII_BANNER_FADE_IN_MS);
    }
    if (elapsed < ASCII_BANNER_FADE_IN_MS + ASCII_BANNER_HOLD_MS) {
      return 1;
    }
    return smoothstep01(1 - (elapsed - ASCII_BANNER_FADE_IN_MS - ASCII_BANNER_HOLD_MS) / ASCII_BANNER_FADE_OUT_MS);
  }

  // Compute safe free horizontal & vertical corridor for embedded ASCII track banners
  // on both Desktop (between open left/right panels) and Mobile (centered in open vertical zone).
  function computeBannerSafeCorridor(cols, rows, charW, cellH) {
    const zen = document.body.classList.contains('zen-active');
    const narrow = isNarrowViewport();
    let leftPx = narrow ? Math.max(10, viewW * 0.05) : viewW * 0.09;
    let rightPx = narrow ? Math.min(viewW - 10, viewW * 0.95) : viewW * 0.91;
    let topPx = narrow ? 150 : viewH * 0.14;
    let bottomPx = narrow ? Math.max(240, viewH - 165) : viewH * 0.86;

    if (!zen && !narrow) {
      const histEl = document.getElementById('history-container');
      if (histEl && !histEl.hidden && !histEl.classList.contains('collapsed')) {
        const r = histEl.getBoundingClientRect();
        if (r.width > 0 && r.right > leftPx) {
          leftPx = r.right + 26;
        }
      }
      for (const id of ['chat-container', 'hearts-container']) {
        const el = document.getElementById(id);
        if (el && !el.hidden && !el.classList.contains('collapsed')) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.left < rightPx) {
            rightPx = r.left - 26;
          }
        }
      }
    } else if (narrow && !zen) {
      // On narrow mobile viewports, place the embedded ASCII title cleanly below collapsed panel headers
      // and above the bottom listeners/cover/trackbar zone so it never clips or hides behind UI chrome.
      let panelsBottom = 64;
      for (const id of ['history-container', 'chat-container', 'hearts-container']) {
        const el = document.getElementById(id);
        if (el && !el.hidden) {
          const r = el.getBoundingClientRect();
          if (r.height > 0 && r.bottom > panelsBottom && r.bottom < viewH * 0.62) {
            panelsBottom = r.bottom;
          }
        }
      }
      topPx = Math.max(76, panelsBottom + 14);
      const bottomBar = document.getElementById('bottom-status-bar');
      const tb = document.getElementById('trackbar');
      let lowerLimit = viewH - 150;
      if (bottomBar) {
        const br = bottomBar.getBoundingClientRect();
        if (br.top > topPx + 60) lowerLimit = Math.min(lowerLimit, br.top - 14);
      } else if (tb) {
        const tr = tb.getBoundingClientRect();
        if (tr.top > topPx + 60) lowerLimit = Math.min(lowerLimit, tr.top - 14);
      }
      bottomPx = Math.max(topPx + 96, lowerLimit);
    }

    // Guarantee a readable central corridor even on narrow laptops with both panels expanded
    const minWidthPx = narrow ? viewW * 0.8 : viewW * 0.24;
    if (rightPx - leftPx < minWidthPx) {
      const mid = (leftPx + rightPx) * 0.5;
      leftPx = Math.max(10, mid - minWidthPx * 0.5);
      rightPx = Math.min(viewW - 10, mid + minWidthPx * 0.5);
    }

    const safeLeftCol = Math.max(1, Math.round(leftPx / Math.max(1, charW)));
    const safeRightCol = Math.min(cols - 1, Math.round(rightPx / Math.max(1, charW)));
    const safeWidthCols = Math.max(12, safeRightCol - safeLeftCol);
    const safeCenterCol = safeLeftCol + safeWidthCols * 0.5;

    const safeTopRow = Math.max(1, Math.round(topPx / Math.max(1, cellH)));
    const safeBottomRow = Math.min(rows - 1, Math.round(bottomPx / Math.max(1, cellH)));
    const safeHeightRows = Math.max(6, safeBottomRow - safeTopRow);
    const safeCenterRow = safeTopRow + safeHeightRows * 0.5;

    return {
      safeLeftCol,
      safeRightCol,
      safeWidthCols,
      safeCenterCol,
      safeTopRow,
      safeBottomRow,
      safeHeightRows,
      safeCenterRow,
    };
  }

  function ensureBannerCanvas(cols, rows, charW, cellH) {
    if (!bannerCtx) return '';
    const aspect = Math.max(0.5, Math.min(3, cellH / Math.max(1, charW)));
    const narrow = isNarrowViewport();
    const corridor = computeBannerSafeCorridor(cols, rows, charW, cellH);
    const key = `${cols}x${rows}x${Math.round(aspect * 10)}|${corridor.safeLeftCol}-${corridor.safeRightCol}|${corridor.safeTopRow}-${corridor.safeBottomRow}|${bannerPrimary}|${bannerSecondary}`;
    if (key === bannerCacheKey) return key;

    bannerCacheKey = key;
    bannerCanvas.width = cols;
    bannerCanvas.height = rows;
    bannerCtx.setTransform(1, 0, 0, 1, 0, 0);
    bannerCtx.clearRect(0, 0, cols, rows);

    const maxCharsPerLine = narrow
      ? Math.max(9, Math.min(18, Math.floor(corridor.safeWidthCols * 0.3)))
      : Math.max(10, Math.min(26, Math.floor(corridor.safeWidthCols * 0.34)));
    const maxPrimaryLines = narrow ? 3 : 2;
    const maxSecondaryLines = narrow ? 2 : 2;
    const lines = [];
    if (bannerPrimary) {
      lines.push(...wrapBannerText(bannerPrimary.toUpperCase(), maxCharsPerLine, maxPrimaryLines));
    }
    if (bannerSecondary) {
      lines.push(...wrapBannerText(bannerSecondary.toUpperCase(), maxCharsPerLine, maxSecondaryLines));
    }
    if (lines.length === 0) return '';

    const safeLogicalH = corridor.safeHeightRows * aspect;
    const maxWidth = corridor.safeWidthCols * (narrow ? 0.94 : 0.92);
    const maxHeight = safeLogicalH * (narrow ? 0.72 : 0.48);
    let size = Math.max(5.5, Math.min(Math.floor(safeLogicalH * (narrow ? 0.22 : 0.16)), Math.floor(maxHeight / lines.length)));

    bannerCtx.setTransform(1, 0, 0, 1 / aspect, 0, 0);
    bannerCtx.textAlign = 'center';
    bannerCtx.textBaseline = 'middle';

    while (size > 4.5) {
      bannerCtx.font = `900 ${size}px sans-serif`;
      let widest = 0;
      for (const l of lines) {
        const w = bannerCtx.measureText(l).width;
        if (w > widest) widest = w;
      }
      if (widest <= maxWidth && size * 1.24 * lines.length <= maxHeight) {
        break;
      }
      size -= 0.5;
    }

    bannerCtx.font = `900 ${size}px sans-serif`;
    bannerCtx.fillStyle = '#ffffff';
    const lineStep = size * 1.24;
    const totalH = lineStep * lines.length;
    const centerLogicalY = corridor.safeCenterRow * aspect;
    const startY = centerLogicalY - totalH * 0.5 + lineStep * 0.5;

    for (let i = 0; i < lines.length; i++) {
      bannerCtx.fillText(lines[i], corridor.safeCenterCol, startY + i * lineStep, maxWidth);
    }
    bannerCtx.setTransform(1, 0, 0, 1, 0, 0);
    return key;
  }

  function renderAsciiLayer(effectiveMode, dtSec, sourceCanvas) {
    if (!asciiEl || !sourceCanvas) return;
    if (effectiveMode === 'fluid' || effectiveMode === 'off') {
      asciiEl.hidden = true;
      return;
    }
    asciiEl.hidden = false;

    let backdropAlpha = 1.0;
    if (effectiveMode === 'hybrid') {
      const targetGlow = resolveTargetHybridGlow();
      const smooth = 1 - Math.exp(-Math.max(0.008, Math.min(0.15, dtSec)) / 0.42);
      currentGlow += (targetGlow - currentGlow) * smooth;
      if (Math.abs(targetGlow - currentGlow) < 0.001) {
        currentGlow = targetGlow;
      }
      const glowCss = Math.round(currentGlow * 100) / 100;
      if (Math.abs(glowCss - lastCssGlow) >= 0.005) {
        document.documentElement.style.setProperty('--hybrid-glow', glowCss.toFixed(2));
        lastCssGlow = glowCss;
      }
      backdropAlpha = Math.max(0.5, Math.min(1, 1 - currentGlow));
    }

    const fontSize = resolveEffectiveAsciiFontSize();
    const rawCharset = getRawActiveCharset();
    const metrics = asciiRenderer.ensureMetrics(rawCharset, fontSize, fontFamily);
    const cols = Math.max(8, Math.ceil(viewW / metrics.charW));
    const rows = Math.max(6, Math.ceil(viewH / metrics.cellH));

    const bannerAlpha = getBannerAlpha();
    const bKey = bannerAlpha > 0.005 ? ensureBannerCanvas(cols, rows, metrics.charW, metrics.cellH) : '';

    const audioDensityLift = Math.min(0.13, sBass * 0.06 + beatFlux * 0.08);
    const effectiveContrast = (activeProfile.contrast || 1.22) * (1 + audioDensityLift);
    const contourGain = 2.6 + sBass * 0.55 + beatFlux * 0.45;

    asciiRenderer.render({
      sourceCanvas,
      viewW,
      viewH,
      fontSize,
      fontFamily,
      rawCharset,
      bgColor,
      bgRGB,
      themeColor,
      themeRGB,
      secondaryRGB: activeProfile.secondaryRGB || DEFAULT_VISUAL_PROFILE.secondaryRGB,
      backdropAlpha,
      colorMix: activeProfile.colorMix ?? 0.68,
      blackFloor: activeProfile.blackFloor ?? 0.115,
      contrast: effectiveContrast,
      gamma: activeProfile.gamma || 1.1,
      highlightKnee: activeProfile.highlightKnee || 0.56,
      contours: asciiContours,
      contourGain,
      bass: sBass,
      mid: sMid,
      high: sHigh,
      beat: beatFlux,
      energy: sEnergy,
      react: activeProfile.react || DEFAULT_VISUAL_PROFILE.react,
      beatBoost: Number(activeProfile.beatBoost) || DEFAULT_VISUAL_PROFILE.beatBoost,
      sparkleStrength: Number(activeProfile.sparkleStrength) || 0.0,
      bannerCanvas: bKey ? bannerCanvas : null,
      bannerKey: bKey,
      bannerAlpha,
    });
  }

  // --- Monotonic Auto-Cycle Driver & Main Render Loop ---

  const diagPayload = {
    engine: 'loading',
    fallbackReason: '',
    presetName: '',
    deckPos: 0,
    deckSize: 0,
    nextSwapSec: null,
    fps: 28,
    bass: 0,
    mid: 0,
    high: 0,
    beat: 0,
    energy: 0,
    asciiBackend: asciiRenderer.getBackend(),
  };

  function emitDiagnostics(nowMs) {
    if (!onDiagnostics || nowMs - lastDiagEmitMs < 80) return;
    lastDiagEmitMs = nowMs;
    const engine = resolveEngineTag();
    diagPayload.engine = engine;
    diagPayload.fallbackReason = engine === 'fallback' ? fallbackReason : '';
    diagPayload.presetName = currentPresetName;
    diagPayload.deckPos = currentDeckPos;
    diagPayload.deckSize = currentDeckSize;
    diagPayload.nextSwapSec = computeNextSwapSec(nowMs);
    diagPayload.fps = Math.round(fpsSmooth);
    diagPayload.bass = sBass;
    diagPayload.mid = sMid;
    diagPayload.high = sHigh;
    diagPayload.beat = beatFlux;
    diagPayload.energy = sEnergy;
    diagPayload.asciiBackend = asciiRenderer.getBackend();
    onDiagnostics(diagPayload);
  }

  function tickMonotonicPresetCycle(nowMs) {
    if (!isButterchurnActive() || presetLoading) return;
    if (partyServerWallClock) {
      const srvWallMs = getPartyWallMs();
      if (srvWallMs === null) return;
      const cycleMs = getCycleMs();
      const slot = computePartyPresetSlot(srvWallMs, cycleMs);
      if (slot !== lastPartySlot || activeStationSlug !== lastPartyStation) {
        const blendSec = lastPartySlot === null ? 0.0 : Number(activeProfile.blendSec) || 3.0;
        loadPartyPresetForSlot(slot, blendSec);
      }
      return;
    }

    const cycleMs = getCycleMs();
    if (nextSwapDueMs <= 0) {
      nextSwapDueMs = nowMs + cycleMs;
    }

    if (!pendingSwap && nowMs >= nextSwapDueMs) {
      pendingSwap = {
        blendSec: Number(activeProfile.blendSec) || 3.0,
        deadlineMs: nowMs + BEAT_SYNC_HARD_TIMEOUT_MS,
        waitQuiet: Boolean(activeProfile.beatSyncWaitQuiet),
      };
    }

    if (pendingSwap) {
      const beatHit = !pendingSwap.waitQuiet && beatFlux >= 0.34;
      const quietHit = pendingSwap.waitQuiet && beatFlux < 0.14 && sEnergy < 0.5;
      const timedOut = nowMs >= pendingSwap.deadlineMs;
      if (beatHit || quietHit || timedOut) {
        const blendSec = pendingSwap.blendSec;
        pendingSwap = null;
        nextSwapDueMs = nowMs + cycleMs;
        loadNextPreset(blendSec);
      }
    }
  }

  function handleButterchurnRenderError(err) {
    if (bcViz && bcViz.gl && typeof bcViz.gl.isContextLost === 'function' && bcViz.gl.isContextLost()) {
      bcContextLost = true;
      fallbackReason = 'WebGL2 context lost (recovering...)';
      notifyRendererState();
      reinitButterchurn();
      return;
    }

    const failedPreset = currentPresetName;
    if (failedPreset) {
      sessionBlacklist.add(failedPreset);
    }
    consecutiveRenderErrors += 1;

    if (typeof console !== 'undefined' && console.warn) {
      console.warn(
        '[visualizer] Preset render error, blacklisting and advancing:',
        failedPreset || '(unknown)',
        err && err.message ? err.message : err,
      );
    }

    if (consecutiveRenderErrors <= MAX_CONSECUTIVE_RENDER_ERRORS) {
      // Load next preset with blend=0.0 so the crashing preset is flushed from prevPreset immediately
      pendingSwap = null;
      nextSwapDueMs = performance.now() + getCycleMs();
      loadNextPreset(0.0);
    } else {
      fallbackReason = `Repeated render errors (${err && err.message ? err.message : 'WebGL/WASM'})`;
      if (initFailures < MAX_INIT_RETRIES) {
        initFailures += 1;
        reinitButterchurn();
      } else {
        bcPermanentFallback = true;
        teardownButterchurn({ preserveFallback: true });
      }
    }
  }

  function drawFrame() {
    if (!enabled || !active || document.hidden || !ctx) {
      rafId = null;
      lastFrameTimeMs = 0;
      lastBcRenderMs = 0;
      return;
    }

    const nowMs = performance.now();
    const rawDtSec = lastFrameTimeMs > 0 ? (nowMs - lastFrameTimeMs) / 1000 : 0.016;
    const dtSec = Math.min(0.05, Math.max(0.004, rawDtSec));
    lastFrameTimeMs = nowMs;

    const curDpr = 1.0;
    const curW = Math.max(1, (canvasEl && canvasEl.clientWidth) || window.innerWidth);
    const curH = Math.max(1, (canvasEl && canvasEl.clientHeight) || window.innerHeight);
    if (curDpr !== dpr || curW !== viewW || curH !== viewH) {
      resize();
    }

    const hasSignal = updateAudioBands(dtSec);
    const eff = resolveEffectiveMode();

    if (isButterchurnActive()) {
      tickMonotonicPresetCycle(nowMs);
      // Render cadence stays locked at smooth >= 30 FPS regardless of flowSpeed.
      // flowSpeed strictly scales Butterchurn's animation elapsedTime so motion slows/speeds
      // fluidly without ever dropping frame rate.
      const renderTargetFps = resolveRenderTargetFps();
      const minFrameMs = 1000 / renderTargetFps;
      const elapsedBc = nowMs - lastBcRenderMs;
      if (lastBcRenderMs === 0 || elapsedBc >= minFrameMs - 1.5) {
        const bcDt = lastBcRenderMs > 0 ? Math.min(0.1, Math.max(1 / 120, elapsedBc / 1000)) : 1 / renderTargetFps;
        const effFlow = resolveEffectiveFlowSpeed();
        if (lastBcRenderMs > 0 && elapsedBc > 4 && elapsedBc < 500) {
          fpsSmooth += 0.18 * (1000 / elapsedBc - fpsSmooth);
        }
        lastBcRenderMs = nowMs;
        let renderedOk = false;
        try {
          // In opaque ASCII mode, skip Butterchurn's redundant GPU->2D blit to #canvas
          // (renderAsciiLayer uploads bcViz.internalCanvas directly to WebGL2 u_source).
          bcViz.outputGl = eff === 'ascii' ? null : ctx;
          if (bcViz.outputGl) {
            ctx.setTransform(1, 0, 0, 1, 0, 0);
          }
          const bassFlowBoost = Number(activeProfile.bassFlowBoost) || 0.12;
          const bassEnv = Math.max(0, Math.min(1, sBass * 0.72 + beatFlux * 0.28));
          const dynamicFlow = effFlow * (1 + bassEnv * bassFlowBoost);
          bcViz.render({ elapsedTime: bcDt * dynamicFlow });
          renderedOk = true;
          consecutiveRenderErrors = 0;
        } catch (err) {
          handleButterchurnRenderError(err);
        }
        if (renderedOk && (eff === 'ascii' || eff === 'hybrid')) {
          // Upload Butterchurn's internal WebGL2 canvas directly to GPU ASCII (avoids 2D copy stall)
          renderAsciiLayer(eff, bcDt, (bcViz && bcViz.internalCanvas) || canvasEl);
        }
      }
    } else {
      if (rawDtSec > 0.002 && rawDtSec < 0.5) {
        fpsSmooth += 0.12 * (1 / rawDtSec - fpsSmooth);
      }
      drawFallback2D(hasSignal);
      if (eff === 'ascii' || eff === 'hybrid') {
        renderAsciiLayer(eff, dtSec, canvasEl);
      }
    }

    emitDiagnostics(nowMs);
    rafId = window.requestAnimationFrame(drawFrame);
  }

  function handleVisibilityChange() {
    if (document.hidden) {
      pendingSwap = null;
      lastFrameTimeMs = 0;
      lastBcRenderMs = 0;
    } else {
      const now = performance.now();
      lastFrameTimeMs = 0;
      lastBcRenderMs = 0;
      if (isButterchurnActive()) {
        if (bcViz.gl && typeof bcViz.gl.isContextLost === 'function' && bcViz.gl.isContextLost()) {
          bcContextLost = true;
          reinitButterchurn();
        } else {
          const cycleMs = getCycleMs();
          if (nextSwapDueMs <= now) {
            // Smoothly trigger a fresh preset shortly after waking from background/sleep
            nextSwapDueMs = now + Math.min(2000, cycleMs);
          } else if (nextSwapDueMs - now > cycleMs) {
            nextSwapDueMs = now + cycleMs;
          }
        }
      } else if (enabled && active && audioCtx && !bcPermanentFallback) {
        ensureButterchurn();
      }
    }
    syncLoop();
  }

  function syncLoop() {
    syncBodyModeClasses();
    if (enabled && active && !document.hidden) {
      if (audioCtx && !bcViz && !bcPermanentFallback) {
        ensureButterchurn();
      }
      if (rafId === null) {
        refreshColors();
        lastFrameTimeMs = 0;
        lastBcRenderMs = 0;
        rafId = window.requestAnimationFrame(drawFrame);
      }
    } else {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      lastFrameTimeMs = 0;
      lastBcRenderMs = 0;
      clearVisuals();
    }
  }

  // --- Title Card & In-Visualization ASCII Track Banner ---

  let titleCardFadeTimer = null;

  function hideTitleCard() {
    bannerStartMs = 0;
    if (titleCardTimer !== null) {
      window.clearTimeout(titleCardTimer);
      titleCardTimer = null;
    }
    if (titleCardFadeTimer !== null) {
      window.clearTimeout(titleCardFadeTimer);
      titleCardFadeTimer = null;
    }
    if (titleCardEl) {
      titleCardEl.classList.remove('visible');
      titleCardEl.hidden = true;
    }
  }

  function announceTrack(station, nowPlaying, { force = false } = {}) {
    if (!titleCardEnabled) {
      hideTitleCard();
      return;
    }
    const parts = normalizeTrackParts(nowPlaying);
    const artist = parts.artist;
    const title = parts.title;
    const stationName = (station && station.name) || '';
    const key = `${station ? station.slug : ''}|${artist}|${title}`;
    if (!force && ((!artist && !title) || key === lastTrackKey)) return;
    if (!artist && !title && !stationName) return;
    lastTrackKey = key;

    const eff = resolveEffectiveMode();
    // Desktop (>768px) in ASCII/Hybrid mode renders the embedded giant ASCII title inside the visualization.
    // Mobile / narrow screens (<=768px) and pure Fluid mode display the clean HTML #title-card (Artist - Title).
    const useAsciiBanner = !isNarrowViewport() && (eff === 'ascii' || eff === 'hybrid');

    if (useAsciiBanner) {
      bannerPrimary = title || artist || stationName;
      bannerSecondary = title && artist ? artist : title ? stationName : '';
      bannerCacheKey = '';
      bannerStartMs = performance.now();

      if (titleCardTimer !== null) {
        window.clearTimeout(titleCardTimer);
        titleCardTimer = null;
      }
      if (titleCardFadeTimer !== null) {
        window.clearTimeout(titleCardFadeTimer);
        titleCardFadeTimer = null;
      }
      if (titleCardEl) {
        titleCardEl.classList.remove('visible');
        titleCardEl.hidden = true;
      }
      return;
    }

    bannerStartMs = 0;
    if (!titleCardEl) return;
    if (titleCardFadeTimer !== null) {
      window.clearTimeout(titleCardFadeTimer);
      titleCardFadeTimer = null;
    }

    const formattedTrack = formatTrackShort(nowPlaying) || stationName || 'LIVE SIGNAL';
    if (titleCardStationEl) titleCardStationEl.textContent = stationName ? `[ ${stationName} ]` : '[ LIVE ]';
    if (titleCardArtistEl) titleCardArtistEl.textContent = formattedTrack;
    if (titleCardTrackEl) {
      titleCardTrackEl.textContent = '';
      titleCardTrackEl.hidden = true;
    }

    titleCardEl.hidden = false;
    titleCardEl.classList.remove('visible');
    window.requestAnimationFrame(() => {
      if (titleCardEnabled && titleCardEl && !titleCardEl.hidden) {
        titleCardEl.classList.add('visible');
      }
    });

    if (titleCardTimer !== null) window.clearTimeout(titleCardTimer);
    titleCardTimer = window.setTimeout(() => {
      titleCardTimer = null;
      if (titleCardEl) {
        titleCardEl.classList.remove('visible');
        titleCardFadeTimer = window.setTimeout(() => {
          titleCardFadeTimer = null;
          if (titleCardEl && !titleCardEl.classList.contains('visible')) {
            titleCardEl.hidden = true;
          }
        }, 900);
      }
    }, TITLE_CARD_DURATION_MS);
  }

  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  resize();

  return {
    applySettings(s) {
      if (!s || typeof s !== 'object') return;
      const prevEff = resolveEffectiveMode();

      enabled = Boolean(s.visualizer);
      configuredMode = typeof s.visualMode === 'string' ? s.visualMode : s.asciiFilter === false ? 'fluid' : 'auto';
      flowSpeed =
        typeof s.flowSpeed === 'number' && Number.isFinite(s.flowSpeed)
          ? Math.max(0.4, Math.min(1.8, s.flowSpeed))
          : 1.0;
      hybridGlowOverride = typeof s.hybridGlow === 'number' && Number.isFinite(s.hybridGlow) ? s.hybridGlow : null;
      asciiResolutionOverride =
        typeof s.asciiResolution === 'number' && Number.isFinite(s.asciiResolution)
          ? Math.max(6, Math.min(32, s.asciiResolution))
          : null;
      asciiContours = Boolean(s.asciiContours);
      asciiEdgeText = typeof s.asciiEdgeText === 'string' && s.asciiEdgeText.trim() ? s.asciiEdgeText : '│░▒▓█▓▒░│';
      titleCardEnabled = Boolean(s.titleCard);
      userCustomCharset = typeof s.customCharset === 'string' ? s.customCharset.slice(0, 20) : '';

      if (!titleCardEnabled) {
        hideTitleCard();
      }

      syncBodyModeClasses({ snapGlow: true });
      const nextEff = resolveEffectiveMode();
      if (nextEff !== prevEff) {
        computeVizDimensions();
        syncCanvasModeSize();
      }
      renderEdgeOverlays();

      if (!enabled) {
        if (bcViz || bcReady || bcInitPromise) {
          teardownButterchurn();
        }
      } else if (audioCtx && !bcViz && !bcPermanentFallback) {
        lastBcRenderMs = 0;
        ensureButterchurn();
      }

      notifyRendererState();
      syncLoop();
    },

    setStation(slug, { blend = true } = {}) {
      const nextSlug = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
      const changed = nextSlug !== activeStationSlug;
      activeStationSlug = nextSlug;
      activeProfile = getStationVisualProfile(nextSlug);

      const prevEff = lastAppliedBodyMode;
      syncBodyModeClasses({ snapGlow: true });
      const nextEff = resolveEffectiveMode();
      if (nextEff !== prevEff) {
        computeVizDimensions();
        syncCanvasModeSize();
      }
      renderEdgeOverlays();

      if (changed && presetMap) {
        pendingSwap = null;
        nextSwapDueMs = performance.now() + getCycleMs();
        lastPartySlot = null;
        lastPartyStation = '';
        getStationDeck(nextSlug);
        if (partyServerWallClock) {
          const srvWallMs = getPartyWallMs();
          if (srvWallMs !== null && isButterchurnActive()) {
            const slot = computePartyPresetSlot(srvWallMs, getCycleMs());
            loadPartyPresetForSlot(slot, blend ? activeProfile.blendSec || 3.0 : 0.0);
          }
        } else if (blend && isButterchurnActive()) {
          loadNextPreset(activeProfile.blendSec || 3.0);
        }
      }
      notifyRendererState();
    },

    onTrackChange() {
      if (partyServerWallClock) return;
      if (!enabled || !active || document.hidden || !isButterchurnActive()) return;
      const now = performance.now();
      if (lastPresetChangeMs > 0 && now - lastPresetChangeMs < TRACK_CHANGE_COOLDOWN_MS) {
        return;
      }
      const trackBlend = Math.max(2.0, Math.min((activeProfile.blendSec || 3.5) * 1.15, 5.5));
      pendingSwap = {
        blendSec: trackBlend,
        deadlineMs: now + BEAT_SYNC_HARD_TIMEOUT_MS,
        waitQuiet: false,
      };
      nextSwapDueMs = now + getCycleMs();
    },

    setEnabled(val) {
      enabled = Boolean(val);
      if (!enabled) {
        teardownButterchurn();
      } else {
        // Re-enabling gives Butterchurn a clean slate if a transient failure occurred earlier
        bcPermanentFallback = false;
        initFailures = 0;
        fallbackReason = '';
        if (audioCtx && !bcViz) {
          ensureButterchurn();
        }
      }
      syncBodyModeClasses();
      renderEdgeOverlays();
      notifyRendererState();
      syncLoop();
    },

    setActive(val) {
      active = Boolean(val);
      syncLoop();
    },

    setAudioGraph({ context, analyser: nextAnalyser, source, analysisNode: nextAnalysis }) {
      const ctxChanged = audioCtx !== (context || null);
      audioCtx = context || null;
      analyser = nextAnalyser || null;
      sourceNode = source || null;
      analysisNode = nextAnalysis || null;

      if (analyser) {
        freqData = new Uint8Array(analyser.frequencyBinCount);
        recomputeBandBins();
      } else {
        freqData = null;
      }

      if (!audioCtx) {
        teardownButterchurn();
      } else if (ctxChanged && enabled && !bcPermanentFallback) {
        ensureButterchurn();
      }

      syncLoop();
    },

    refreshTheme() {
      refreshColors();
      if (!enabled || !active) {
        clearVisuals();
      }
    },

    announceTrack,

    setPartyClock(clockFn) {
      const nextFn = typeof clockFn === 'function' ? clockFn : null;
      const wasParty = Boolean(partyServerWallClock);
      partyServerWallClock = nextFn;
      if (nextFn) {
        pendingSwap = null;
        lastPartySlot = null;
        lastPartyStation = '';
        const srvWallMs = getPartyWallMs();
        if (srvWallMs !== null && isButterchurnActive()) {
          const slot = computePartyPresetSlot(srvWallMs, getCycleMs());
          loadPartyPresetForSlot(slot, Math.min(activeProfile.blendSec || 2.5, 2.5));
        }
      } else if (wasParty) {
        lastPartySlot = null;
        lastPartyStation = '';
        nextSwapDueMs = performance.now() + getCycleMs();
      }
      notifyRendererState();
    },

    nextPreset(blendOverride) {
      if (isButterchurnActive()) {
        pendingSwap = null;
        nextSwapDueMs = performance.now() + getCycleMs();
        const b = typeof blendOverride === 'number' ? blendOverride : Math.min(activeProfile.blendSec || 2.5, 2.5);
        loadNextPreset(b);
      }
    },

    getBannerMetrics() {
      const fontSize = resolveEffectiveAsciiFontSize();
      const metrics = asciiRenderer.ensureMetrics(getRawActiveCharset(), fontSize, fontFamily);
      const cols = Math.max(8, Math.ceil(viewW / metrics.charW));
      const rows = Math.max(6, Math.ceil(viewH / metrics.cellH));
      const corridor = computeBannerSafeCorridor(cols, rows, metrics.charW, metrics.cellH);
      const alpha = getBannerAlpha();
      const eff = resolveEffectiveMode();
      return {
        viewW,
        viewH,
        cols,
        rows,
        fontSize,
        charW: metrics.charW,
        cellH: metrics.cellH,
        bannerActive: alpha > 0.005,
        bannerAlpha: alpha,
        bannerMode: !isNarrowViewport() && (eff === 'ascii' || eff === 'hybrid') ? 'ascii' : eff !== 'off' ? 'html' : 'none',
        titleCardVisible: Boolean(titleCardEl && !titleCardEl.hidden && titleCardEl.classList.contains('visible')),
        safeLeftCol: corridor.safeLeftCol,
        safeRightCol: corridor.safeRightCol,
        safeWidthCols: corridor.safeWidthCols,
        safeTopRow: corridor.safeTopRow,
        safeBottomRow: corridor.safeBottomRow,
        safeLeftPx: Math.round(corridor.safeLeftCol * metrics.charW),
        safeRightPx: Math.round(corridor.safeRightCol * metrics.charW),
        safeTopPx: Math.round(corridor.safeTopRow * metrics.cellH),
        safeBottomPx: Math.round(corridor.safeBottomRow * metrics.cellH),
      };
    },

    getRendererState() {
      return buildRendererStateSnapshot();
    },
  };
}
