/* visualizer.js — Station-curated Butterchurn WASM (24-30 FPS flow cap, beat-synced shuffle bag) + GPU WebGL2 ASCII glyph-atlas + Kick-Onset Beat Detector */

import { isTouchDevice } from './settings.js';
import { createAsciiRenderer } from './ascii-gpu.js';
import { STATION_PRESET_POOLS } from './preset-pools.js';

const TITLE_CARD_DURATION_MS = 7800;
const ASCII_BANNER_FADE_IN_MS = 1400;
const ASCII_BANNER_HOLD_MS = 5400;
const ASCII_BANNER_FADE_OUT_MS = 2400;
const ASCII_BANNER_TOTAL_MS = ASCII_BANNER_FADE_IN_MS + ASCII_BANNER_HOLD_MS + ASCII_BANNER_FADE_OUT_MS;
const TRACK_CHANGE_COOLDOWN_MS = 12000;
const BEAT_SYNC_WINDOW_MS = 2500;
const RESHUFFLE_TAIL_GUARD = 3;
const MAX_PRESET_SHADER_CHARS = 4800;
const FALLBACK_CHARSET = ' .:-=+*#%@';

// Empirically identified WASM-crashing presets excluded from every pool & fallback
const BLOCKED_PRESETS = new Set([
  'Flexi + Martin - astral projection',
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

// Station-curated visual & audio-reactivity profiles (35 exclusive lightweight presets per station, 0 overlaps,
// frequent smooth beat-synced cycling, tailored EQ/headroom, 2-tone palette harmony, 13-14.5px GPU ASCII).
export const STATION_VISUAL_PROFILES = {
  riot: {
    label: 'RIOT',
    defaultMode: 'ascii',
    hybridGlow: 0.14,
    zenGlow: 0.24,
    asciiFontSize: 14.5,
    targetFps: 30,
    cycleMs: 18000,
    blendSec: 2.0,
    beatSyncWaitQuiet: false,
    charset: ' .:-=+*#%@',
    colorMix: 0.34,
    secondaryRGB: [255, 195, 170],
    analysisGain: 0.5,
    analysisEQ: { type: 'peaking', frequency: 1100, Q: 0.9, gain: 4.5 },
    bandWeights: { bass: 0.48, mid: 0.42, high: 0.1 },
    kickMix: { sub: 0.62, mid: 0.38 },
    kickSensitivity: 1.05,
    beatFloor: 0.036,
    attack: 0.68,
    release: 0.2,
    contrast: 1.24,
    blackFloor: 0.13,
    gamma: 0.88,
    highlightKnee: 0.3,
    react: [0.038, 0.04, 0.0, 0.0],
    sparkleStrength: 0.58,
    avoidMuddyRed: false,
    remixModes: [0, 1],
    presets: STATION_PRESET_POOLS.riot,
  },
  fuzz: {
    label: 'FUZZ',
    defaultMode: 'hybrid',
    hybridGlow: 0.2,
    zenGlow: 0.34,
    asciiFontSize: 13.5,
    targetFps: 28,
    cycleMs: 26000,
    blendSec: 6.0,
    beatSyncWaitQuiet: false,
    charset: " .':~^*oO8@",
    colorMix: 0.54,
    secondaryRGB: [224, 62, 168],
    analysisGain: 0.6,
    analysisEQ: { type: 'peaking', frequency: 720, Q: 0.8, gain: 4.5 },
    bandWeights: { bass: 0.44, mid: 0.48, high: 0.08 },
    kickMix: { sub: 0.68, mid: 0.32 },
    kickSensitivity: 1.18,
    beatFloor: 0.032,
    attack: 0.34,
    release: 0.09,
    contrast: 1.16,
    blackFloor: 0.12,
    gamma: 0.86,
    highlightKnee: 0.28,
    react: [0.016, 0.26, 0.0, 0.05],
    sparkleStrength: 0.38,
    avoidMuddyRed: false,
    remixModes: [0, 1, 3],
    presets: STATION_PRESET_POOLS.fuzz,
  },
  pulse: {
    label: 'PULSE',
    defaultMode: 'hybrid',
    hybridGlow: 0.26,
    zenGlow: 0.44,
    asciiFontSize: 13,
    targetFps: 30,
    cycleMs: 24000,
    blendSec: 5.0,
    beatSyncWaitQuiet: false,
    charset: ' .,:;+=xX#%@',
    colorMix: 0.56,
    secondaryRGB: [32, 224, 255],
    analysisGain: 0.54,
    analysisEQ: { type: 'lowshelf', frequency: 120, Q: 0.8, gain: 4.5 },
    bandWeights: { bass: 0.62, mid: 0.14, high: 0.24 },
    kickMix: { sub: 0.88, mid: 0.12 },
    kickSensitivity: 1.05,
    beatFloor: 0.036,
    attack: 0.72,
    release: 0.22,
    contrast: 1.2,
    blackFloor: 0.12,
    gamma: 0.86,
    highlightKnee: 0.28,
    react: [0.034, 0.06, 0.0, 0.0],
    sparkleStrength: 0.68,
    avoidMuddyRed: true,
    remixModes: [0, 1, 2, 3],
    presets: STATION_PRESET_POOLS.pulse,
  },
  nocturne: {
    label: 'NOCTURNE',
    defaultMode: 'hybrid',
    hybridGlow: 0.18,
    zenGlow: 0.3,
    asciiFontSize: 13.5,
    targetFps: 24,
    cycleMs: 30000,
    blendSec: 7.5,
    beatSyncWaitQuiet: true,
    charset: ' .,:;-~=+*',
    colorMix: 0.36,
    secondaryRGB: [158, 92, 255],
    analysisGain: 0.66,
    analysisEQ: { type: 'lowpass', frequency: 2200, Q: 0.75, gain: 0 },
    bandWeights: { bass: 0.66, mid: 0.24, high: 0.1 },
    kickMix: { sub: 0.82, mid: 0.18 },
    kickSensitivity: 1.38,
    beatFloor: 0.022,
    attack: 0.24,
    release: 0.07,
    contrast: 1.08,
    blackFloor: 0.16,
    gamma: 0.94,
    highlightKnee: 0.34,
    react: [0.008, 0.08, 0.0, 0.18],
    sparkleStrength: 0.36,
    avoidMuddyRed: false,
    remixModes: [0, 3],
    presets: STATION_PRESET_POOLS.nocturne,
  },
  groove: {
    label: 'GROOVE',
    defaultMode: 'hybrid',
    hybridGlow: 0.2,
    zenGlow: 0.32,
    asciiFontSize: 14,
    targetFps: 25,
    cycleMs: 26000,
    blendSec: 5.5,
    beatSyncWaitQuiet: false,
    charset: ' .~-=+*#%@',
    colorMix: 0.52,
    secondaryRGB: [44, 214, 102],
    analysisGain: 0.64,
    analysisEQ: { type: 'lowshelf', frequency: 125, Q: 0.75, gain: 5.2 },
    bandWeights: { bass: 0.66, mid: 0.24, high: 0.1 },
    kickMix: { sub: 0.84, mid: 0.16 },
    kickSensitivity: 1.28,
    beatFloor: 0.026,
    attack: 0.34,
    release: 0.11,
    contrast: 1.13,
    blackFloor: 0.12,
    gamma: 0.88,
    highlightKnee: 0.28,
    react: [0.018, 0.16, 0.016, 0.06],
    sparkleStrength: 0.4,
    avoidMuddyRed: false,
    remixModes: [0, 1, 3],
    presets: STATION_PRESET_POOLS.groove,
  },
  asphalt: {
    label: 'ASPHALT',
    defaultMode: 'ascii',
    hybridGlow: 0.16,
    zenGlow: 0.26,
    asciiFontSize: 14.5,
    targetFps: 30,
    cycleMs: 20000,
    blendSec: 2.2,
    beatSyncWaitQuiet: false,
    charset: ' .,:;+=xX$#@',
    colorMix: 0.42,
    secondaryRGB: [68, 220, 255],
    analysisGain: 0.56,
    analysisEQ: { type: 'lowshelf', frequency: 105, Q: 0.9, gain: 5.2 },
    bandWeights: { bass: 0.58, mid: 0.28, high: 0.14 },
    kickMix: { sub: 0.82, mid: 0.18 },
    kickSensitivity: 1.08,
    beatFloor: 0.034,
    attack: 0.64,
    release: 0.2,
    contrast: 1.22,
    blackFloor: 0.13,
    gamma: 0.88,
    highlightKnee: 0.3,
    react: [0.036, 0.05, 0.008, 0.0],
    sparkleStrength: 0.62,
    avoidMuddyRed: false,
    remixModes: [0, 1],
    presets: STATION_PRESET_POOLS.asphalt,
  },
};

const DEFAULT_VISUAL_PROFILE = {
  label: 'DEFAULT',
  defaultMode: 'ascii',
  hybridGlow: 0.18,
  zenGlow: 0.28,
  asciiFontSize: 14,
  targetFps: 30,
  cycleMs: 24000,
  blendSec: 3.6,
  beatSyncWaitQuiet: false,
  charset: FALLBACK_CHARSET,
  colorMix: 0.5,
  secondaryRGB: [180, 220, 255],
  analysisGain: 0.56,
  analysisEQ: { type: 'lowshelf', frequency: 120, Q: 0.8, gain: 3.5 },
  bandWeights: { bass: 0.54, mid: 0.32, high: 0.14 },
  kickMix: { sub: 0.78, mid: 0.22 },
  kickSensitivity: 1.1,
  beatFloor: 0.034,
  attack: 0.48,
  release: 0.14,
  contrast: 1.15,
  blackFloor: 0.12,
  gamma: 0.88,
  highlightKnee: 0.28,
  react: [0.02, 0.08, 0.0, 0.04],
  sparkleStrength: 0.45,
  avoidMuddyRed: false,
  remixModes: [0, 1],
  presets: [],
};

export function getStationVisualProfile(slug) {
  const key = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
  return STATION_VISUAL_PROFILES[key] || DEFAULT_VISUAL_PROFILE;
}

function isPresetSafe(preset, name) {
  if (name && BLOCKED_PRESETS.has(name)) {
    return false;
  }
  if (!preset || !Object.prototype.hasOwnProperty.call(preset, 'init_eqs_eel')) {
    return false;
  }
  const b = preset.baseVals || {};
  if (Number(b.invert || 0) >= 1) return false;
  if (Number(b.solarize || 0) >= 1) return false;
  if (Number(b.brighten || 0) >= 1) return false;
  if (Number(b.gammaadj ?? 1) > 2.05) return false;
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

function wrapBannerText(text, maxChars) {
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
      if (lines.length === 2) break;
    }
  }
  if (current && lines.length < 2) {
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
  let hybridGlowOverride = null; // null => use active station profile default
  let asciiResolutionOverride = null; // null => use active station profile asciiFontSize (13-14.5px)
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

  // Per-preset subtle GPU visual remixing vector: [mirrorMode, secondaryBias, flipY, sparkleStrength]
  const activeRemix = new Float32Array([0, 0, 0, 0.45]);

  // Web Audio references & zero-allocation rolling AGC + raw kick-onset beat detector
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

  // Rolling AGC envelopes (~3.5-4.5s window, unity-sum blend)
  let agcBassFloor = 0.04;
  let agcBassPeak = 0.45;
  let agcMidFloor = 0.03;
  let agcMidPeak = 0.38;
  let agcHighFloor = 0.02;
  let agcHighPeak = 0.3;
  const agcScratch = new Float32Array(9);

  // Raw sub-bass/kick onset detector state (computed BEFORE AGC so BEAT never sticks at 0%)
  let prevKickRaw = 0;
  let shortKickAvg = 0.1;
  let kickPeakTrack = 0.08;

  let sBass = 0;
  let sMid = 0;
  let sHigh = 0;
  let sEnergy = 0;
  let beatFlux = 0;
  let peaks = [];

  // Butterchurn WASM state (capped 24-30 FPS, per-station Fisher-Yates full-deck shuffle)
  let bcModulePromise = null;
  let bcFailed = false;
  let bcViz = null;
  let bcBoundAudioCtx = null;
  let bcReady = false;
  let bcInitToken = 0;
  let presetMap = null;
  let safePresetNames = [];
  const stationDecks = new Map();
  let currentPresetName = '';
  let presetCycleTimer = null;
  let lastPresetChangeMs = 0;
  let lastBcRenderMs = 0;
  let pendingPresetSwap = null; // { blendSec, deadlineMs, waitQuiet }
  let presetLoading = false;

  // Live diagnostics state
  let fpsSmooth = 30;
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
      return 13.5;
    }
    return Math.max(6, Math.min(32, Number(activeProfile.asciiFontSize) || 14));
  }

  function getRawActiveCharset() {
    if (userCustomCharset && userCustomCharset.length > 0) {
      return userCustomCharset;
    }
    return activeProfile.charset || FALLBACK_CHARSET;
  }

  function rollPresetRemix() {
    const modes = activeProfile.remixModes || [0, 1];
    const mode = Math.random() < 0.6 ? 0 : modes[Math.floor(Math.random() * modes.length)];
    const secBias = (Math.random() - 0.5) * 0.36;
    const flipY = activeStationSlug === 'fuzz' || activeStationSlug === 'groove' ? (Math.random() < 0.35 ? 1 : 0) : 0;
    activeRemix[0] = mode;
    activeRemix[1] = secBias;
    activeRemix[2] = flipY;
    activeRemix[3] = Number(activeProfile.sparkleStrength) || 0.45;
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

  function resolveRendererModeTag() {
    if (!enabled) return 'off';
    if (bcReady && bcViz && !bcFailed) {
      return 'butterchurn-wasm';
    }
    if (bcFailed) {
      return '2d-fallback';
    }
    return '2d-loading';
  }

  function buildRendererStateSnapshot() {
    const eff = resolveEffectiveMode();
    const activeDeck = stationDecks.get(activeStationSlug || 'default');
    return {
      mode: resolveRendererModeTag(),
      asciiBackend: asciiRenderer.getBackend(),
      flowSpeed,
      effectiveMode: eff,
      configuredMode,
      stationSlug: activeStationSlug || 'default',
      profileLabel: activeProfile.label,
      profileMode: activeProfile.defaultMode,
      targetFps: Number(activeProfile.targetFps) || 30,
      hybridGlow: resolveEffectiveHybridGlow(),
      zenGlow: resolveEffectiveZenGlow(),
      currentGlow,
      asciiFontSize: resolveEffectiveAsciiFontSize(),
      poolSize: (activeDeck && activeDeck.queue.length) || (activeProfile.presets ? activeProfile.presets.length : 0),
      presetName: currentPresetName,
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
    const maxW = mobile ? 480 : eff === 'fluid' ? 960 : 768;
    const maxH = mobile ? 640 : eff === 'fluid' ? 540 : 432;
    const scale = Math.min(1, maxW / Math.max(1, viewW), maxH / Math.max(1, viewH));
    vizW = Math.max(256, Math.round(viewW * scale));
    vizH = Math.max(192, Math.round(viewH * scale));
  }

  function syncCanvasModeSize() {
    if (!canvasEl || !ctx) return;
    if (bcViz && bcReady && !bcFailed) {
      if (canvasEl.width !== vizW || canvasEl.height !== vizH) {
        canvasEl.width = vizW;
        canvasEl.height = vizH;
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      try {
        bcViz.setRendererSize(vizW, vizH);
      } catch (_) {
        // Ignore resize error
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
    const maxDpr = isNarrowOrTouch() ? 1.0 : 1.5;
    dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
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

  // --- Per-Station Fisher-Yates Full-Deck Preset Shuffle & Butterchurn WASM Lifecycle ---

  function getStationSafePool(slug) {
    if (!presetMap || safePresetNames.length === 0) return [];
    const profile = getStationVisualProfile(slug);
    const curated = (profile.presets || []).filter(
      (name) => Object.prototype.hasOwnProperty.call(presetMap, name) && isPresetSafe(presetMap[name], name),
    );
    return curated.length >= 6 ? curated : safePresetNames;
  }

  function buildShuffledDeck(pool, lastPlayed) {
    const shuffled = shuffleArray(pool);
    if (shuffled.length > 1 && Array.isArray(lastPlayed) && lastPlayed.length > 0) {
      const guardTail = new Set(lastPlayed.slice(-RESHUFFLE_TAIL_GUARD));
      if (guardTail.has(shuffled[0])) {
        const eligible = [];
        for (let i = 1; i < shuffled.length; i++) {
          if (!guardTail.has(shuffled[i])) {
            eligible.push(i);
          }
        }
        if (eligible.length > 0) {
          const swapIdx = eligible[Math.floor(Math.random() * eligible.length)];
          const tmp = shuffled[0];
          shuffled[0] = shuffled[swapIdx];
          shuffled[swapIdx] = tmp;
        }
      }
    }
    return shuffled;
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

  function stopPresetCycle() {
    pendingPresetSwap = null;
    if (presetCycleTimer !== null) {
      window.clearInterval(presetCycleTimer);
      presetCycleTimer = null;
    }
  }

  function scheduleBeatSyncedPresetSwap(blendSec) {
    if (!bcReady || !bcViz || bcFailed) return;
    const b = typeof blendSec === 'number' && Number.isFinite(blendSec) ? blendSec : activeProfile.blendSec || 3.6;
    pendingPresetSwap = {
      blendSec: b,
      deadlineMs: performance.now() + BEAT_SYNC_WINDOW_MS,
      waitQuiet: Boolean(activeProfile.beatSyncWaitQuiet),
    };
  }

  function restartPresetCycle() {
    stopPresetCycle();
    if (!bcReady || !bcViz || bcFailed) return;
    const cycleMs = Math.max(12000, Number(activeProfile.cycleMs) || 24000);
    presetCycleTimer = window.setInterval(() => {
      if (enabled && active && !document.hidden && bcReady && bcViz) {
        scheduleBeatSyncedPresetSwap(activeProfile.blendSec || 3.6);
      }
    }, cycleMs);
  }

  function teardownButterchurn() {
    bcInitToken += 1;
    stopPresetCycle();
    bcViz = null;
    bcBoundAudioCtx = null;
    bcReady = false;
    presetLoading = false;
    currentPresetName = '';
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
    if (!bcViz || !presetMap || presetLoading) return false;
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
    const blend = typeof blendTime === 'number' && Number.isFinite(blendTime) ? blendTime : activeProfile.blendSec || 3.6;
    const token = bcInitToken;
    try {
      for (let tries = 0; tries < 8; tries++) {
        if (deck.index >= deck.queue.length) {
          deck.queue = buildShuffledDeck(pool, deck.lastPlayed);
          deck.index = 0;
        }
        const name = deck.queue[deck.index];
        deck.index += 1;
        if (deck.queue.length > 1 && name === currentPresetName && tries < 5) {
          continue;
        }
        const preset = presetMap[name];
        if (!isPresetSafe(preset, name)) {
          continue;
        }
        try {
          await bcViz.loadPreset(preset, blend);
          if (token !== bcInitToken) return false;
          currentPresetName = name;
          recordStationPlayed(slug, name);
          rollPresetRemix();
          lastPresetChangeMs = performance.now();
          notifyRendererState();
          return true;
        } catch (_) {
          // Try another preset if one fails WASM compilation
        }
      }
      return false;
    } finally {
      presetLoading = false;
    }
  }

  async function ensureButterchurn() {
    if (!enabled || bcFailed || !audioCtx || !canvasEl) return;
    if (bcViz && bcBoundAudioCtx === audioCtx) return;

    teardownButterchurn();
    const token = bcInitToken;

    try {
      if (typeof WebAssembly !== 'object') {
        throw new Error('WebAssembly unsupported');
      }
      const { isSupported, butterchurn, presets } = await loadButterchurnModules();
      if (token !== bcInitToken || !enabled || !audioCtx) return;

      if (!isSupported()) {
        throw new Error('WebGL2/WebAudio unsupported');
      }

      presetMap = presets;
      safePresetNames = Object.keys(presets).filter((k) => isPresetSafe(presets[k], k));
      if (safePresetNames.length === 0) {
        throw new Error('No safe WASM-compatible presets available');
      }
      getStationDeck(activeStationSlug);

      computeVizDimensions();
      canvasEl.width = vizW;
      canvasEl.height = vizH;
      if (ctx) ctx.setTransform(1, 0, 0, 1, 0, 0);

      const viz = butterchurn.createVisualizer(audioCtx, canvasEl, {
        width: vizW,
        height: vizH,
        pixelRatio: 1,
        onlyUseWASM: true,
      });

      const tapNode = analysisNode || sourceNode || analyser;
      if (tapNode) {
        viz.connectAudio(tapNode);
      }

      bcViz = viz;
      bcBoundAudioCtx = audioCtx;

      const loaded = await loadNextPreset(0.0);
      if (token !== bcInitToken || !enabled) return;
      if (!loaded) {
        throw new Error('Failed to load initial WASM preset');
      }

      bcReady = true;
      lastBcRenderMs = 0;
      syncCanvasModeSize();
      notifyRendererState();
      restartPresetCycle();
    } catch (err) {
      if (token !== bcInitToken) return;
      bcFailed = true;
      teardownButterchurn();
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[visualizer] Butterchurn WASM unavailable, using 2D fallback:', err && err.message ? err.message : err);
      }
    }
  }

  // --- Zero-Allocation Rolling AGC + Raw Kick-Onset Beat Detector ---

  function recomputeBandBins() {
    if (!analyser || !audioCtx) return;
    const binCount = analyser.frequencyBinCount;
    const hzPerBin = (audioCtx.sampleRate || 44100) / (analyser.fftSize || 512);
    bassBinStart = Math.max(1, Math.floor(20 / hzPerBin));
    subBassBinEnd = Math.min(binCount - 1, Math.max(bassBinStart + 1, Math.ceil(130 / hzPerBin)));
    bassBinEnd = Math.min(binCount - 1, Math.max(subBassBinEnd + 1, Math.ceil(190 / hzPerBin)));
    midBinEnd = Math.min(binCount - 1, Math.max(bassBinEnd + 1, Math.ceil(2200 / hzPerBin)));
    highBinEnd = Math.min(binCount, Math.max(midBinEnd + 1, Math.ceil(12000 / hzPerBin)));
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
    const kickSens = Number(activeProfile.kickSensitivity) || 1.1;
    const beatFloor = Number(activeProfile.beatFloor) || 0.034;
    const kickRaw = km.sub * rawSubBass + km.mid * rawMid;
    const onset = Math.max(0, kickRaw - prevKickRaw);
    prevKickRaw = kickRaw;

    const shortAlpha = 1 - Math.exp(-dt / 0.34);
    shortKickAvg += (kickRaw - shortKickAvg) * shortAlpha;
    const deltaAboveAvg = Math.max(0, kickRaw - shortKickAvg * 1.03);
    const rawFlux = (onset * 1.6 + deltaAboveAvg * 2.0) * kickSens;

    const peakAlpha = rawFlux > kickPeakTrack ? 1 - Math.exp(-dt / 0.08) : 1 - Math.exp(-dt / 2.2);
    kickPeakTrack = Math.max(beatFloor, kickPeakTrack + (rawFlux - kickPeakTrack) * peakAlpha);
    const normBeat = Math.max(0, Math.min(1, rawFlux / kickPeakTrack));

    updateBandAgc(rawBass, agcBassFloor, agcBassPeak, 0.065, dt, agcScratch, 0);
    const normBass = agcScratch[0];
    agcBassFloor = agcScratch[3];
    agcBassPeak = agcScratch[6];

    updateBandAgc(rawMid, agcMidFloor, agcMidPeak, 0.055, dt, agcScratch, 1);
    const normMid = agcScratch[1];
    agcMidFloor = agcScratch[4];
    agcMidPeak = agcScratch[7];

    updateBandAgc(rawHigh, agcHighFloor, agcHighPeak, 0.05, dt, agcScratch, 2);
    const normHigh = agcScratch[2];
    agcHighFloor = agcScratch[5];
    agcHighPeak = agcScratch[8];

    const frames60 = Math.min(3.0, Math.max(0.25, dt * 60));
    const atk = 1 - Math.pow(1 - Math.min(0.92, activeProfile.attack || 0.48), frames60);
    const rel = 1 - Math.pow(1 - Math.min(0.6, activeProfile.release || 0.14), frames60);

    sBass += (normBass > sBass ? atk : rel) * (normBass - sBass);
    sMid += (normMid > sMid ? atk : rel) * (normMid - sMid);
    sHigh += (normHigh > sHigh ? atk : rel) * (normHigh - sHigh);

    const w = activeProfile.bandWeights || DEFAULT_VISUAL_PROFILE.bandWeights;
    sEnergy = Math.max(0, Math.min(1, w.bass * sBass + w.mid * sMid + w.high * sHigh));

    const beatAtk = 1 - Math.pow(1 - 0.78, frames60);
    const beatRel = 1 - Math.pow(1 - 0.15, frames60);
    beatFlux += (normBeat > beatFlux ? beatAtk : beatRel) * (normBeat - beatFlux);

    return true;
  }

  // --- Lightweight 2D Canvas Fallback (only while Butterchurn WASM is loading or unsupported) ---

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

  // --- Desktop In-Visualization Giant ASCII Track Banner (silky smoothstep fade-in/out) ---

  function getBannerAlpha() {
    if (!titleCardEnabled || !bannerStartMs || (!bannerPrimary && !bannerSecondary)) return 0;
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

  function ensureBannerCanvas(cols, rows, charW, cellH) {
    if (!bannerCtx) return '';
    const aspect = Math.max(0.5, Math.min(3, cellH / Math.max(1, charW)));
    const key = `${cols}x${rows}x${Math.round(aspect * 10)}|${bannerPrimary}|${bannerSecondary}`;
    if (key === bannerCacheKey) return key;

    bannerCacheKey = key;
    bannerCanvas.width = cols;
    bannerCanvas.height = rows;
    bannerCtx.setTransform(1, 0, 0, 1, 0, 0);
    bannerCtx.clearRect(0, 0, cols, rows);

    const maxCharsPerLine = Math.max(10, Math.floor(cols * 0.28));
    const lines = [];
    if (bannerPrimary) {
      lines.push(...wrapBannerText(bannerPrimary.toUpperCase(), maxCharsPerLine));
    }
    if (bannerSecondary) {
      lines.push(...wrapBannerText(bannerSecondary.toUpperCase(), maxCharsPerLine).slice(0, 1));
    }
    if (lines.length === 0) {
      return '';
    }

    const logicalH = rows * aspect;
    const maxWidth = cols * 0.86;
    const maxHeight = logicalH * 0.42;
    let size = Math.max(7, Math.min(Math.floor(logicalH * 0.16), Math.floor(maxHeight / lines.length)));

    bannerCtx.setTransform(1, 0, 0, 1 / aspect, 0, 0);
    bannerCtx.textAlign = 'center';
    bannerCtx.textBaseline = 'middle';

    while (size > 6) {
      bannerCtx.font = `900 ${size}px sans-serif`;
      let widest = 0;
      for (const l of lines) {
        const w = bannerCtx.measureText(l).width;
        if (w > widest) widest = w;
      }
      if (widest <= maxWidth && size * 1.24 * lines.length <= maxHeight) {
        break;
      }
      size -= 1;
    }

    bannerCtx.font = `900 ${size}px sans-serif`;
    bannerCtx.fillStyle = '#ffffff';
    const lineStep = size * 1.24;
    const totalH = lineStep * lines.length;
    const startY = logicalH * 0.5 - totalH * 0.5 + lineStep * 0.5;

    for (let i = 0; i < lines.length; i++) {
      bannerCtx.fillText(lines[i], cols * 0.5, startY + i * lineStep, maxWidth);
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

    const bannerAlpha = !isNarrowViewport() ? getBannerAlpha() : 0;
    const bKey = bannerAlpha > 0.005 ? ensureBannerCanvas(cols, rows, metrics.charW, metrics.cellH) : '';

    const audioDensityLift = sEnergy * 0.14 + beatFlux * 0.22;
    const effectiveContrast = (activeProfile.contrast || 1.15) * (1 + audioDensityLift);
    const contourGain = 3.1 + sEnergy * 1.1 + beatFlux * 1.4;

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
      colorMix: activeProfile.colorMix ?? 0.5,
      blackFloor: activeProfile.blackFloor || 0.12,
      contrast: effectiveContrast,
      gamma: activeProfile.gamma || 0.88,
      highlightKnee: activeProfile.highlightKnee || 0.28,
      avoidMuddyRed: Boolean(activeProfile.avoidMuddyRed),
      contours: asciiContours,
      contourGain,
      bass: sBass,
      mid: sMid,
      high: sHigh,
      beat: beatFlux,
      energy: sEnergy,
      react: activeProfile.react || DEFAULT_VISUAL_PROFILE.react,
      remix: activeRemix,
      bannerCanvas: bKey ? bannerCanvas : null,
      bannerKey: bKey,
      bannerAlpha,
    });
  }

  // --- Main Render Loop ---

  const diagPayload = {
    fps: 30,
    bass: 0,
    mid: 0,
    high: 0,
    beat: 0,
    energy: 0,
    mode: 'butterchurn-wasm',
    asciiBackend: asciiRenderer.getBackend(),
  };

  function emitDiagnostics(nowMs) {
    if (!onDiagnostics || nowMs - lastDiagEmitMs < 66) return;
    lastDiagEmitMs = nowMs;
    diagPayload.fps = Math.round(fpsSmooth);
    diagPayload.bass = sBass;
    diagPayload.mid = sMid;
    diagPayload.high = sHigh;
    diagPayload.beat = beatFlux;
    diagPayload.energy = sEnergy;
    diagPayload.mode = resolveRendererModeTag();
    diagPayload.asciiBackend = asciiRenderer.getBackend();
    onDiagnostics(diagPayload);
  }

  function maybeTriggerPendingBeatSyncedPreset(nowMs) {
    if (!pendingPresetSwap || presetLoading || !bcReady || !bcViz) return;
    const { blendSec, deadlineMs, waitQuiet } = pendingPresetSwap;
    const beatHit = !waitQuiet && beatFlux >= 0.36;
    const quietMoment = waitQuiet && beatFlux < 0.14 && sEnergy < 0.5;
    const expired = nowMs >= deadlineMs;
    if (beatHit || quietMoment || expired) {
      pendingPresetSwap = null;
      loadNextPreset(blendSec);
    }
  }

  function drawFrame() {
    if (!enabled || !active || document.hidden || !ctx) {
      rafId = null;
      lastFrameTimeMs = 0;
      return;
    }

    const nowMs = performance.now();
    const rawDtSec = lastFrameTimeMs > 0 ? (nowMs - lastFrameTimeMs) / 1000 : 0.016;
    const dtSec = Math.min(0.05, Math.max(0.004, rawDtSec));
    lastFrameTimeMs = nowMs;

    const maxDpr = isNarrowOrTouch() ? 1.0 : 1.5;
    const curDpr = Math.min(window.devicePixelRatio || 1, maxDpr);
    const curW = Math.max(1, (canvasEl && canvasEl.clientWidth) || window.innerWidth);
    const curH = Math.max(1, (canvasEl && canvasEl.clientHeight) || window.innerHeight);
    if (curDpr !== dpr || curW !== viewW || curH !== viewH) {
      resize();
    }

    const hasSignal = updateAudioBands(dtSec);
    const eff = resolveEffectiveMode();

    if (bcViz && bcReady && !bcFailed) {
      maybeTriggerPendingBeatSyncedPreset(nowMs);
      const baseFps = Number(activeProfile.targetFps) || 30;
      const targetFps = Math.max(15, Math.min(45, baseFps * flowSpeed));
      const minFrameMs = 1000 / targetFps;
      const elapsedBc = nowMs - lastBcRenderMs;
      if (lastBcRenderMs === 0 || elapsedBc >= minFrameMs - 1.5) {
        const bcDt = lastBcRenderMs > 0 ? Math.min(0.25, Math.max(0.01, elapsedBc / 1000)) : 1 / targetFps;
        if (lastBcRenderMs > 0) {
          fpsSmooth += 0.18 * (1 / bcDt - fpsSmooth);
        }
        lastBcRenderMs = nowMs;
        try {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          bcViz.render();
        } catch (_) {
          bcFailed = true;
          teardownButterchurn();
          drawFallback2D(hasSignal);
        }
        if (eff === 'ascii' || eff === 'hybrid') {
          renderAsciiLayer(eff, bcDt, canvasEl);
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

  function syncLoop() {
    syncBodyModeClasses();
    if (enabled && active && !document.hidden) {
      if (audioCtx && !bcViz && !bcFailed) {
        ensureButterchurn();
      }
      if (rafId === null) {
        refreshColors();
        rafId = window.requestAnimationFrame(drawFrame);
      }
    } else {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      clearVisuals();
    }
  }

  // --- Title Card & In-Visualization ASCII Track Banner ---

  function hideTitleCard() {
    bannerStartMs = 0;
    if (titleCardTimer !== null) {
      window.clearTimeout(titleCardTimer);
      titleCardTimer = null;
    }
    if (titleCardEl) {
      titleCardEl.classList.remove('visible');
    }
  }

  function announceTrack(station, nowPlaying, { force = false } = {}) {
    if (!titleCardEnabled) {
      hideTitleCard();
      return;
    }
    const artist = (nowPlaying && nowPlaying.artist) || '';
    const title = (nowPlaying && nowPlaying.title) || '';
    const stationName = (station && station.name) || '';
    const key = `${station ? station.slug : ''}|${artist}|${title}`;
    if (!force && ((!artist && !title) || key === lastTrackKey)) return;
    if (!artist && !title && !stationName) return;
    lastTrackKey = key;

    const eff = resolveEffectiveMode();
    const useAsciiBanner = (eff === 'ascii' || eff === 'hybrid') && !isNarrowViewport();

    if (useAsciiBanner) {
      bannerPrimary = title || artist || stationName;
      bannerSecondary = title && artist ? artist : title ? stationName : '';
      bannerCacheKey = '';
      bannerStartMs = performance.now();

      if (titleCardEl) {
        titleCardEl.classList.remove('visible');
        titleCardEl.hidden = true;
      }
      return;
    }

    bannerStartMs = 0;
    if (!titleCardEl) return;
    if (titleCardStationEl) titleCardStationEl.textContent = stationName ? `[ ${stationName} ]` : '[ LIVE ]';
    if (titleCardArtistEl) titleCardArtistEl.textContent = title || artist || stationName || 'LIVE SIGNAL';
    if (titleCardTrackEl) titleCardTrackEl.textContent = title && artist ? artist : '';

    titleCardEl.hidden = false;
    titleCardEl.classList.remove('visible');
    window.requestAnimationFrame(() => {
      if (titleCardEnabled) {
        titleCardEl.classList.add('visible');
      }
    });

    if (titleCardTimer !== null) window.clearTimeout(titleCardTimer);
    titleCardTimer = window.setTimeout(() => {
      titleCardTimer = null;
      if (titleCardEl) titleCardEl.classList.remove('visible');
    }, TITLE_CARD_DURATION_MS);
  }

  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', syncLoop);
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
        if (bcViz || bcReady || bcModulePromise) {
          teardownButterchurn();
        }
      } else if (audioCtx && !bcViz && !bcFailed) {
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
      rollPresetRemix();

      const prevEff = lastAppliedBodyMode;
      syncBodyModeClasses({ snapGlow: true });
      const nextEff = resolveEffectiveMode();
      if (nextEff !== prevEff) {
        computeVizDimensions();
        syncCanvasModeSize();
      }
      renderEdgeOverlays();

      if (changed && presetMap) {
        pendingPresetSwap = null;
        getStationDeck(nextSlug);
        if (blend && bcReady && bcViz && !bcFailed) {
          loadNextPreset(activeProfile.blendSec || 3.6);
        }
        restartPresetCycle();
      }
      notifyRendererState();
    },

    onTrackChange() {
      if (!enabled || !active || document.hidden || !bcReady || !bcViz || bcFailed) return;
      const now = performance.now();
      if (lastPresetChangeMs > 0 && now - lastPresetChangeMs < TRACK_CHANGE_COOLDOWN_MS) {
        return;
      }
      // Gentle, musical preset crossfade on track change (3.6s–7.5s)
      const trackBlend = Math.max(3.6, Math.min((activeProfile.blendSec || 3.6) * 1.25, 7.5));
      scheduleBeatSyncedPresetSwap(trackBlend);
      restartPresetCycle();
    },

    setEnabled(val) {
      enabled = Boolean(val);
      if (!enabled) {
        teardownButterchurn();
      } else if (audioCtx && !bcViz && !bcFailed) {
        ensureButterchurn();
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
      } else if (ctxChanged && enabled && !bcFailed) {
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

    nextPreset(blendOverride) {
      if (bcViz && bcReady && !bcFailed) {
        pendingPresetSwap = null;
        const b = typeof blendOverride === 'number' ? blendOverride : Math.min(activeProfile.blendSec || 2.8, 3.2);
        loadNextPreset(b);
        restartPresetCycle();
      }
    },

    getRendererState() {
      return buildRendererStateSnapshot();
    },
  };
}
