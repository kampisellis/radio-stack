/* visualizer.js — Procedural WebGL2 default engine + lazy Butterchurn WASM (30 FPS cap) + Rolling AGC + temporal-smoothed ASCII */

import { isTouchDevice } from './settings.js';
import { createProceduralEngine } from './procedural.js';

const TITLE_CARD_DURATION_MS = 6500;
const ASCII_BANNER_FADE_IN_MS = 550;
const ASCII_BANNER_HOLD_MS = 5800;
const ASCII_BANNER_FADE_OUT_MS = 1200;
const ASCII_BANNER_TOTAL_MS = ASCII_BANNER_FADE_IN_MS + ASCII_BANNER_HOLD_MS + ASCII_BANNER_FADE_OUT_MS;
const TRACK_CHANGE_COOLDOWN_MS = 20000;
const MILKDROP_MIN_FRAME_MS = 1000 / 30; // ~28–30 FPS cap so Butterchurn never runs 2–4x faster on 120Hz/144Hz displays
const ASCII_CHAR_HYSTERESIS = 0.2;
const FALLBACK_CHARSET = ' .:-=+*#%@';

// Empirically identified WASM-crashing presets excluded from every pool & fallback
const BLOCKED_PRESETS = new Set([
  'Flexi + Martin - astral projection',
]);

// Empirically benchmarked per-station visual profiles (8-10 curated clean dark-background presets per station;
// rejecting muddy full-screen washes, whiteouts, and WASM-crashing presets).
export const STATION_VISUAL_PROFILES = {
  riot: {
    label: 'RIOT',
    defaultMode: 'ascii',
    hybridGlow: 0.12,
    zenGlow: 0.2,
    asciiFontSize: 10.5,
    asciiPersist: 0.45,
    cycleMs: 32000,
    blendSec: 1.4,
    charset: ' .:-=+*#%@',
    colorMix: 0.34,
    analysisGain: 0.9,
    bandWeights: { bass: 0.5, mid: 0.42, high: 0.08 },
    attack: 0.65,
    release: 0.18,
    contrast: 1.24,
    blackFloor: 0.12,
    gamma: 0.88,
    flareStrength: 0.24,
    avoidMuddyRed: false,
    presets: [
      'Cope - The Neverending Explosion of Red Liquid Fire',
      'martin - chain breaker',
      'martin - The Bridge of Khazad-Dum',
      'martin - extreme heat',
      'martin - witchcraft reloaded',
      'sawtooth grin roam',
      '_Rovastar + Geiss - Hurricane Nightmare (Posterize Mix)',
      'Aderrasi - Storm of the Eye (Thunder) - mash0000 - quasi pseudo meta concentrics',
      'shifter - liquid circuitry - conjugoth',
      'AdamFx 2 Geiss, Zylot and Flexi - Reaction Diffusion 3 (Overload Mix 2) EATIT4 hypno',
    ],
  },
  fuzz: {
    label: 'FUZZ',
    defaultMode: 'hybrid',
    hybridGlow: 0.2,
    zenGlow: 0.34,
    asciiFontSize: 9.5,
    asciiPersist: 0.62,
    cycleMs: 50000,
    blendSec: 5.5,
    charset: " .':~^*oO8@",
    colorMix: 0.72,
    analysisGain: 1.08,
    bandWeights: { bass: 0.46, mid: 0.46, high: 0.08 },
    attack: 0.28,
    release: 0.07,
    contrast: 1.12,
    blackFloor: 0.11,
    gamma: 0.86,
    flareStrength: 0.18,
    avoidMuddyRed: false,
    presets: [
      '_Geiss - Desert Rose 2',
      'Phat+fiShbRaiN+Eo.S_Mandala_Chasers_remix',
      'ORB - Waaa',
      'Zylot - Paint Spill (Music Reactive Paint Mix)',
      'suksma - uninitialized variabowl (hydroponic chronic)',
      'suksma - Rovastar - Sunflower Passion (Enlightment Mix)_Phat_edit + flexi und martin shaders - circumflex in character classes in regular expression',
      'flexi - swing out on the spiral',
      'Rovastar - Oozing Resistance',
      'Geiss - Reaction Diffusion 2',
      "TonyMilkdrop - Magellan's Nebula [Flexi - you enter first + multiverse]",
    ],
  },
  pulse: {
    label: 'PULSE',
    defaultMode: 'hybrid',
    hybridGlow: 0.26,
    zenGlow: 0.44,
    asciiFontSize: 8.5,
    asciiPersist: 0.5,
    cycleMs: 52000,
    blendSec: 4.8,
    charset: ' .,:;+=xX#%@',
    colorMix: 0.76,
    analysisGain: 0.96,
    bandWeights: { bass: 0.62, mid: 0.14, high: 0.24 },
    attack: 0.72,
    release: 0.22,
    contrast: 1.18,
    blackFloor: 0.11,
    gamma: 0.86,
    flareStrength: 0.2,
    avoidMuddyRed: true,
    presets: [
      'Rovastar + Loadus + Geiss - FractalDrop (Triple Mix)',
      'Fumbling_Foo + En D & Martin - Mandelverse',
      'martin - reflections on black tiles',
      'martin - disco mix 4',
      'martin [shadow harlequins shape code] - fata morgana',
      'martin, flexi, fishbrain + sto - enterstate [random mashup]',
      'martin - glass corridor',
      'martin + flexi - diamond cutter [prismaticvortex.com] - camille - i wish i wish i wish i was constrained',
      'martin - fruit machine',
      'flexi + amandio c - organic12-3d-2.milk',
    ],
  },
  nocturne: {
    label: 'NOCTURNE',
    defaultMode: 'hybrid',
    hybridGlow: 0.16,
    zenGlow: 0.28,
    asciiFontSize: 8.5,
    asciiPersist: 0.65,
    cycleMs: 60000,
    blendSec: 7.5,
    charset: ' .,:;-~=+*',
    colorMix: 0.38,
    analysisGain: 1.32,
    bandWeights: { bass: 0.64, mid: 0.26, high: 0.1 },
    attack: 0.16,
    release: 0.05,
    contrast: 1.06,
    blackFloor: 0.14,
    gamma: 0.94,
    flareStrength: 0.12,
    avoidMuddyRed: false,
    presets: [
      '_Aderrasi - Wanderer in Curved Space - mash0000 - faclempt kibitzing meshuggana schmaltz (Geiss color mix)',
      'Zylot - Star Ornament',
      'Zylot - True Visionary (Final Mix)',
      'shifter - dark tides bdrv mix 2',
      'shifter - escape (sigur ros)',
      'martin - frosty caves 2',
      'martin - angel flight',
      'martin - bombyx mori',
      'martin - stormy sea (2010 update)',
      'Flexi - truly soft piece of software - this is generic texturing (Jelly) ',
    ],
  },
  groove: {
    label: 'GROOVE',
    defaultMode: 'hybrid',
    hybridGlow: 0.2,
    zenGlow: 0.32,
    asciiFontSize: 9.5,
    asciiPersist: 0.58,
    cycleMs: 44000,
    blendSec: 4.5,
    charset: ' .~-=+*#%@',
    colorMix: 0.65,
    analysisGain: 1.14,
    bandWeights: { bass: 0.66, mid: 0.24, high: 0.1 },
    attack: 0.24,
    release: 0.09,
    contrast: 1.1,
    blackFloor: 0.11,
    gamma: 0.88,
    flareStrength: 0.15,
    avoidMuddyRed: false,
    presets: [
      'martin - another kind of groove',
      'Martin - charisma',
      'Flexi - mindblob [shiny mix]',
      'Geiss, Flexi + Stahlregen - Thumbdrum Tokamak [crossfiring aftermath jelly mashup]',
      'Zylot - Paint Spill (Music Reactive Paint Mix)',
      'suksma - uninitialized variabowl (hydroponic chronic)',
      'Flexi - truly soft piece of software - this is generic texturing (Jelly) ',
      'Rovastar - Oozing Resistance',
      'flexi - swing out on the spiral',
    ],
  },
  asphalt: {
    label: 'ASPHALT',
    defaultMode: 'ascii',
    hybridGlow: 0.15,
    zenGlow: 0.24,
    asciiFontSize: 10.5,
    asciiPersist: 0.46,
    cycleMs: 36000,
    blendSec: 1.8,
    charset: ' .,:;+=xX$#@',
    colorMix: 0.42,
    analysisGain: 1.02,
    bandWeights: { bass: 0.58, mid: 0.3, high: 0.12 },
    attack: 0.6,
    release: 0.2,
    contrast: 1.22,
    blackFloor: 0.12,
    gamma: 0.88,
    flareStrength: 0.2,
    avoidMuddyRed: false,
    presets: [
      'flexi + geiss - pogo cubes vs. tokamak vs. game of life [stahls jelly 4.5 finish]',
      'martin - reflections on black tiles',
      'suksma - Hexcollie - Julian Carnival - shimmy dumb grid',
      'suksma - heretical crosscut playpen',
      'Unchained - Rewop',
      'Flexi - area 51',
      '$$$ Royal - Mashup (431)',
      'martin, flexi, fishbrain + sto - enterstate [random mashup]',
      '_Mig_049',
      '_Mig_085',
    ],
  },
};

const DEFAULT_VISUAL_PROFILE = {
  label: 'DEFAULT',
  defaultMode: 'ascii',
  hybridGlow: 0.18,
  zenGlow: 0.28,
  asciiFontSize: 9.5,
  asciiPersist: 0.52,
  cycleMs: 40000,
  blendSec: 3.0,
  charset: FALLBACK_CHARSET,
  colorMix: 0.6,
  analysisGain: 1.0,
  bandWeights: { bass: 0.5, mid: 0.35, high: 0.15 },
  attack: 0.42,
  release: 0.11,
  contrast: 1.12,
  blackFloor: 0.11,
  gamma: 0.88,
  flareStrength: 0.18,
  avoidMuddyRed: false,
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
  const gamma = Number(b.gammaadj ?? 1);
  if (gamma >= 2.5) return false;
  if (Number(b.brighten || 0) >= 1 && gamma >= 2.0) return false;
  return true;
}

function rgbToHsvTuple(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = rn > gn ? (rn > bn ? rn : bn) : gn > bn ? gn : bn;
  const min = rn < gn ? (rn < bn ? rn : bn) : gn < bn ? gn : bn;
  const d = max - min;
  const s = max > 0 ? d / max : 0;
  let h = 0;
  if (d > 0.0001) {
    if (max === rn) {
      h = ((gn - bn) / d) % 6;
      if (h < 0) h += 6;
    } else if (max === gn) {
      h = (bn - rn) / d + 2;
    } else {
      h = (rn - gn) / d + 4;
    }
  }
  return [h, s, max];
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

function quantizeChannel(v) {
  const q = Math.round(v / 24) * 24;
  return q < 0 ? 0 : q > 255 ? 255 : q;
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
  const asciiCtx = asciiEl ? asciiEl.getContext('2d') : null;

  const sampleCanvas = document.createElement('canvas');
  const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

  const bannerCanvas = document.createElement('canvas');
  const bannerCtx = bannerCanvas.getContext('2d', { willReadFrequently: true });

  const touchDevice = isTouchDevice();

  // Playback, engine, mode & station profile state
  let enabled = false;
  let active = false;
  let visualEngine = 'procedural'; // 'procedural' | 'milkdrop'
  let configuredMode = 'auto'; // 'auto' | 'ascii' | 'hybrid' | 'fluid'
  let flowSpeed = 1.0;
  let hybridGlowOverride = null; // null => use active station profile default
  let asciiResolutionOverride = null; // null => use active station profile asciiFontSize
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

  // Procedural WebGL2 default engine (created lazily, zero Butterchurn WASM overhead)
  let proceduralEngine = null;
  let lastMorphChangeMs = 0;

  // Web Audio references & zero-allocation rolling AGC + band/beat-flux buffers
  let audioCtx = null;
  let analyser = null;
  let sourceNode = null;
  let analysisNode = null;
  let freqData = null;
  let timeData = null;
  let bassBinStart = 1;
  let bassBinEnd = 3;
  let midBinEnd = 24;
  let highBinEnd = 96;
  let agcBassFloor = 0.04;
  let agcBassPeak = 0.42;
  let agcMidFloor = 0.03;
  let agcMidPeak = 0.36;
  let agcHighFloor = 0.02;
  let agcHighPeak = 0.28;
  let sBass = 0;
  let sMid = 0;
  let sHigh = 0;
  let sEnergy = 0;
  let energyAvg = 0.08;
  let beatFlux = 0;
  let frameAvgLum = 0.28;
  let peaks = [];
  let prevLumBuf = new Float32Array(0);
  let prevCharIdxBuf = new Int16Array(0);
  let prevAsciiGridKey = '';

  // Butterchurn WASM state (strictly lazy — never initialized in default 'procedural' engine)
  let bcModulePromise = null;
  let bcFailed = false;
  let bcViz = null;
  let bcBoundAudioCtx = null;
  let bcReady = false;
  let bcInitToken = 0;
  let presetMap = null;
  let safePresetNames = [];
  let presetQueue = [];
  let presetIndex = 0;
  let currentPresetName = '';
  let presetCycleTimer = null;
  let lastPresetChangeMs = 0;
  let lastBcRenderMs = 0;

  // Live diagnostics state
  let fpsSmooth = 60;
  let lastDiagEmitMs = 0;

  // Dimensions & styling
  let themeColor = '#ff2a2a';
  let themeRGB = [255, 42, 42];
  let themeHSV = [0, 0.835, 1];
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

  // Cached monospace-verified charset
  let cachedCharsetKey = '';
  let cachedSafeCharset = FALLBACK_CHARSET;

  // In-visualization giant ASCII track banner state
  let bannerPrimary = '';
  let bannerSecondary = '';
  let bannerStartMs = 0;
  let bannerCacheKey = '';
  let bannerData = null;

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
      // On narrow/touch viewports, auto-mode drops hybrid -> ascii for smoother FPS & battery life.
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
      return Math.max(4, Math.min(32, asciiResolutionOverride));
    }
    if (isNarrowViewport()) {
      return 9.5;
    }
    return Math.max(4, Math.min(32, Number(activeProfile.asciiFontSize) || 9.5));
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

  function ensureProceduralEngine() {
    if (!proceduralEngine) {
      proceduralEngine = createProceduralEngine();
      proceduralEngine.setFlowSpeed(flowSpeed);
      if (activeStationSlug) {
        proceduralEngine.setStation(activeStationSlug, { instant: true });
      }
      proceduralEngine.resize(vizW, vizH);
    }
    return proceduralEngine;
  }

  function resolveRendererModeTag() {
    if (!enabled) return 'off';
    if (visualEngine === 'procedural') {
      const eng = ensureProceduralEngine();
      return eng.getBackend();
    }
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
    return {
      mode: resolveRendererModeTag(),
      visualEngine,
      flowSpeed,
      effectiveMode: eff,
      configuredMode,
      stationSlug: activeStationSlug || 'default',
      profileLabel: activeProfile.label,
      profileMode: activeProfile.defaultMode,
      hybridGlow: resolveEffectiveHybridGlow(),
      zenGlow: resolveEffectiveZenGlow(),
      currentGlow,
      asciiFontSize: resolveEffectiveAsciiFontSize(),
      poolSize: presetQueue.length || (activeProfile.presets ? activeProfile.presets.length : 0),
      presetName: visualEngine === 'milkdrop' ? currentPresetName : '',
      morph: proceduralEngine ? proceduralEngine.getMorph() : null,
      fps: Math.round(fpsSmooth),
      milkdropInitialized: Boolean(bcModulePromise || bcViz),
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
    themeHSV = rgbToHsvTuple(themeRGB[0], themeRGB[1], themeRGB[2]);
    bgColor = (styles.getPropertyValue('--bg-color') || '#000000').trim();
    bgRGB = parseHexColor(bgColor);
    const f = (styles.getPropertyValue('--font-mono') || 'monospace').trim();
    if (f) fontFamily = f;
  }

  function computeVizDimensions() {
    if (visualEngine === 'procedural') {
      // Smart resolution scaling: max 960x540 desktop, max 480x854 (portrait) / 854x480 (landscape) mobile at DPR <= 1.0
      const mobile = isNarrowOrTouch();
      const maxW = mobile ? (viewW <= viewH ? 480 : 854) : 960;
      const maxH = mobile ? (viewW <= viewH ? 854 : 480) : 540;
      const scale = Math.min(1, maxW / Math.max(1, viewW), maxH / Math.max(1, viewH));
      vizW = Math.max(240, Math.round(viewW * scale));
      vizH = Math.max(180, Math.round(viewH * scale));
      return;
    }
    const eff = resolveEffectiveMode();
    const capDpr = isNarrowOrTouch() ? Math.min(window.devicePixelRatio || 1, 1.5) : 1;
    const targetW = eff === 'fluid' ? viewW * capDpr : viewW;
    const targetH = eff === 'fluid' ? viewH * capDpr : viewH;
    const scale = Math.min(1, 1280 / Math.max(1, targetW), 720 / Math.max(1, targetH));
    vizW = Math.max(256, Math.round(targetW * scale));
    vizH = Math.max(192, Math.round(targetH * scale));
  }

  function syncCanvasModeSize() {
    if (!canvasEl || !ctx) return;
    if (visualEngine === 'procedural') {
      if (canvasEl.width !== vizW || canvasEl.height !== vizH) {
        canvasEl.width = vizW;
        canvasEl.height = vizH;
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (proceduralEngine) {
        proceduralEngine.resize(vizW, vizH);
      }
      return;
    }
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
      const eff = resolveEffectiveMode();
      const fallbackDpr = eff === 'fluid' && isNarrowOrTouch() ? Math.min(dpr, 1.5) : dpr;
      const targetW = Math.max(1, Math.floor(viewW * fallbackDpr));
      const targetH = Math.max(1, Math.floor(viewH * fallbackDpr));
      if (canvasEl.width !== targetW || canvasEl.height !== targetH) {
        canvasEl.width = targetW;
        canvasEl.height = targetH;
      }
      ctx.setTransform(fallbackDpr, 0, 0, fallbackDpr, 0, 0);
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
    if (asciiCtx && asciiEl) {
      asciiCtx.save();
      asciiCtx.setTransform(1, 0, 0, 1, 0, 0);
      asciiCtx.clearRect(0, 0, asciiEl.width, asciiEl.height);
      asciiCtx.restore();
    }
    syncBodyModeClasses();
  }

  function resize() {
    const maxDpr = isNarrowOrTouch() ? 1.5 : 2;
    dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
    viewW = Math.max(1, (canvasEl && canvasEl.clientWidth) || window.innerWidth);
    viewH = Math.max(1, (canvasEl && canvasEl.clientHeight) || window.innerHeight);

    syncBodyModeClasses();
    computeVizDimensions();
    syncCanvasModeSize();

    if (asciiEl && asciiCtx) {
      asciiEl.width = Math.max(1, Math.round(viewW * dpr));
      asciiEl.height = Math.max(1, Math.round(viewH * dpr));
      asciiCtx.setTransform(asciiEl.width / viewW, 0, 0, asciiEl.height / viewH, 0, 0);
    }

    renderEdgeOverlays();
    notifyRendererState();

    if (!enabled || !active) {
      clearVisuals();
    }
  }

  // --- Curated Preset Pool & Butterchurn WASM Lifecycle ---

  function buildStationPresetQueue(slug) {
    if (!presetMap || safePresetNames.length === 0) return [];
    const profile = getStationVisualProfile(slug);
    const curated = (profile.presets || []).filter(
      (name) => Object.prototype.hasOwnProperty.call(presetMap, name) && isPresetSafe(presetMap[name], name),
    );
    const pool = curated.length >= 4 ? curated : safePresetNames;
    return shuffleArray(pool);
  }

  function stopPresetCycle() {
    if (presetCycleTimer !== null) {
      window.clearInterval(presetCycleTimer);
      presetCycleTimer = null;
    }
  }

  function restartPresetCycle() {
    stopPresetCycle();
    if (!bcReady || !bcViz || bcFailed) return;
    const cycleMs = Math.max(12000, Number(activeProfile.cycleMs) || 30000);
    presetCycleTimer = window.setInterval(() => {
      if (enabled && active && !document.hidden && bcReady && bcViz) {
        loadNextPreset(activeProfile.blendSec || 2.6);
      }
    }, cycleMs);
  }

  function teardownButterchurn() {
    bcInitToken += 1;
    stopPresetCycle();
    bcViz = null;
    bcBoundAudioCtx = null;
    bcReady = false;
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
    if (!bcViz || !presetMap) return false;
    if (presetQueue.length === 0) {
      presetQueue = buildStationPresetQueue(activeStationSlug);
      presetIndex = 0;
    }
    if (presetQueue.length === 0) return false;

    const blend = typeof blendTime === 'number' && Number.isFinite(blendTime) ? blendTime : activeProfile.blendSec || 2.6;
    const token = bcInitToken;
    for (let tries = 0; tries < 6; tries++) {
      const name = presetQueue[presetIndex % presetQueue.length];
      presetIndex = (presetIndex + 1) % presetQueue.length;
      if (presetQueue.length > 1 && name === currentPresetName && tries < 4) {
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
        lastPresetChangeMs = performance.now();
        notifyRendererState();
        return true;
      } catch (_) {
        // Try another preset if one fails WASM compilation
      }
    }
    return false;
  }

  async function ensureButterchurn() {
    if (visualEngine !== 'milkdrop' || !enabled || bcFailed || !audioCtx || !canvasEl) return;
    if (bcViz && bcBoundAudioCtx === audioCtx) return;

    teardownButterchurn();
    const token = bcInitToken;

    try {
      if (typeof WebAssembly !== 'object') {
        throw new Error('WebAssembly unsupported');
      }
      const { isSupported, butterchurn, presets } = await loadButterchurnModules();
      if (token !== bcInitToken || visualEngine !== 'milkdrop' || !enabled || !audioCtx) return;

      if (!isSupported()) {
        throw new Error('WebGL2/WebAudio unsupported');
      }

      presetMap = presets;
      safePresetNames = Object.keys(presets).filter((k) => isPresetSafe(presets[k], k));
      if (safePresetNames.length === 0) {
        throw new Error('No safe WASM-compatible presets available');
      }
      presetQueue = buildStationPresetQueue(activeStationSlug);
      presetIndex = 0;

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

      // Tap the parallel analysis GainNode (never the direct speaker path)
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

  // --- Zero-Allocation Rolling AGC + Band & Beat-Flux Analyzer ---

  function recomputeBandBins() {
    if (!analyser || !audioCtx) return;
    const binCount = analyser.frequencyBinCount;
    const hzPerBin = (audioCtx.sampleRate || 44100) / (analyser.fftSize || 512);
    bassBinStart = Math.max(1, Math.floor(20 / hzPerBin));
    bassBinEnd = Math.min(binCount - 1, Math.max(bassBinStart + 1, Math.ceil(160 / hzPerBin)));
    midBinEnd = Math.min(binCount - 1, Math.max(bassBinEnd + 1, Math.ceil(2000 / hzPerBin)));
    highBinEnd = Math.min(binCount, Math.max(midBinEnd + 1, Math.ceil(12000 / hzPerBin)));
  }

  function updateBandAgc(raw, floor, peak, minSpan, dt, outBuf, idx) {
    const floorAlpha = raw < floor ? 1 - Math.exp(-dt / 0.45) : 1 - Math.exp(-dt / 5.2);
    const peakAlpha = raw > peak ? 1 - Math.exp(-dt / 0.18) : 1 - Math.exp(-dt / 5.0);
    const nextFloor = floor + (raw - floor) * floorAlpha;
    const nextPeak = Math.max(nextFloor + minSpan, peak + (raw - peak) * peakAlpha);
    const span = Math.max(minSpan, nextPeak - nextFloor * 0.85);
    const agcNorm = Math.max(0, Math.min(1, (raw - nextFloor * 0.85) / span));
    outBuf[idx] = Math.max(0, Math.min(1, agcNorm * 0.78 + raw * 0.34));
    outBuf[idx + 3] = nextFloor;
    outBuf[idx + 6] = nextPeak;
  }

  const agcScratch = new Float32Array(9); // [0..2]=norm, [3..5]=floor, [6..8]=peak

  function updateAudioBands(dtSec) {
    const dt = Math.min(0.05, Math.max(0.004, Number(dtSec) || 0.016));
    if (!analyser || !freqData) {
      const decay = Math.exp(-dt / 0.22);
      const beatDecay = Math.exp(-dt / 0.16);
      sBass *= decay;
      sMid *= decay;
      sHigh *= decay;
      sEnergy *= decay;
      beatFlux *= beatDecay;
      if (sBass < 0.001) sBass = 0;
      if (sMid < 0.001) sMid = 0;
      if (sHigh < 0.001) sHigh = 0;
      if (sEnergy < 0.001) sEnergy = 0;
      if (beatFlux < 0.001) beatFlux = 0;
      return false;
    }

    analyser.getByteFrequencyData(freqData);

    let bassSum = 0;
    let bassPeak = 0;
    for (let i = bassBinStart; i < bassBinEnd; i++) {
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

    const bassCount = Math.max(1, bassBinEnd - bassBinStart);
    const midCount = Math.max(1, midBinEnd - bassBinEnd);
    const highCount = Math.max(1, highBinEnd - midBinEnd);

    const rawBass = (bassSum / (bassCount * 255)) * 0.7 + (bassPeak / 255) * 0.3;
    const rawMid = midSum / (midCount * 255);
    const rawHigh = highSum / (highCount * 255);
    const hasSignal = rawBass > 0.012 || rawMid > 0.012 || rawHigh > 0.012;

    if (!hasSignal) {
      // Smooth exponential decay to 0 during pause or silence; gently relax AGC envelopes
      const decay = Math.exp(-dt / 0.24);
      const beatDecay = Math.exp(-dt / 0.16);
      const envRelax = 1 - Math.exp(-dt / 2.2);
      sBass *= decay;
      sMid *= decay;
      sHigh *= decay;
      sEnergy *= decay;
      beatFlux *= beatDecay;
      agcBassFloor += (0.04 - agcBassFloor) * envRelax;
      agcBassPeak += (0.42 - agcBassPeak) * envRelax;
      agcMidFloor += (0.03 - agcMidFloor) * envRelax;
      agcMidPeak += (0.36 - agcMidPeak) * envRelax;
      agcHighFloor += (0.02 - agcHighFloor) * envRelax;
      agcHighPeak += (0.28 - agcHighPeak) * envRelax;
      if (sBass < 0.001) sBass = 0;
      if (sMid < 0.001) sMid = 0;
      if (sHigh < 0.001) sHigh = 0;
      if (sEnergy < 0.001) sEnergy = 0;
      if (beatFlux < 0.001) beatFlux = 0;
      return false;
    }

    // Rolling 4–6s AGC expands compressed/normalized Liquidsoap radio streams into full 0..1 musical dynamic range
    updateBandAgc(rawBass, agcBassFloor, agcBassPeak, 0.085, dt, agcScratch, 0);
    const normBass = agcScratch[0];
    agcBassFloor = agcScratch[3];
    agcBassPeak = agcScratch[6];

    updateBandAgc(rawMid, agcMidFloor, agcMidPeak, 0.065, dt, agcScratch, 1);
    const normMid = agcScratch[1];
    agcMidFloor = agcScratch[4];
    agcMidPeak = agcScratch[7];

    updateBandAgc(rawHigh, agcHighFloor, agcHighPeak, 0.055, dt, agcScratch, 2);
    const normHigh = agcScratch[2];
    agcHighFloor = agcScratch[5];
    agcHighPeak = agcScratch[8];

    // Frame-rate independent attack/release (60Hz reference)
    const frames60 = Math.min(3.0, Math.max(0.25, dt * 60));
    const atk = 1 - Math.pow(1 - Math.min(0.92, activeProfile.attack || 0.42), frames60);
    const rel = 1 - Math.pow(1 - Math.min(0.6, activeProfile.release || 0.11), frames60);

    sBass += (normBass > sBass ? atk : rel) * (normBass - sBass);
    sMid += (normMid > sMid ? atk : rel) * (normMid - sMid);
    sHigh += (normHigh > sHigh ? atk : rel) * (normHigh - sHigh);

    const w = activeProfile.bandWeights || DEFAULT_VISUAL_PROFILE.bandWeights;
    const weighted = Math.max(0, Math.min(1, w.bass * sBass + w.mid * sMid + w.high * sHigh));
    sEnergy = weighted;

    // Gentle rolling baseline + positive flux peak detector (musical, non-strobing)
    const avgAlpha = 1 - Math.exp(-dt / 0.55);
    energyAvg += avgAlpha * (weighted - energyAvg);
    const instantFlux = Math.max(0, weighted - energyAvg * 1.12);
    const normFlux = Math.min(1, instantFlux * 3.2);
    const beatAtk = 1 - Math.pow(1 - 0.52, frames60);
    const beatRel = 1 - Math.pow(1 - 0.13, frames60);
    beatFlux += (normFlux > beatFlux ? beatAtk : beatRel) * (normFlux - beatFlux);

    return true;
  }

  // --- 2D Canvas Spectrum Fallback Renderer ---

  function drawGrid2D() {
    ctx.save();
    ctx.strokeStyle = themeColor;
    ctx.globalAlpha = 0.08;
    ctx.lineWidth = 1;
    const step = 32;
    ctx.beginPath();
    for (let x = 0; x < viewW; x += step) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, viewH);
    }
    for (let y = 0; y < viewH; y += step) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(viewW, y + 0.5);
    }
    ctx.stroke();
    ctx.restore();
  }

  function drawFallback2D(hasSignal) {
    if (!ctx) return;
    const eff = resolveEffectiveMode();
    const fallbackDpr = eff === 'fluid' && isNarrowOrTouch() ? Math.min(dpr, 1.5) : dpr;
    ctx.setTransform(fallbackDpr, 0, 0, fallbackDpr, 0, 0);
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, viewW, viewH);
    drawGrid2D();

    const barCount = Math.max(24, Math.min(64, Math.floor(viewW / 22)));
    if (peaks.length !== barCount) {
      peaks = new Array(barCount).fill(0);
    }

    const padX = Math.max(24, viewW * 0.14);
    const usableW = Math.max(120, viewW - padX * 2);
    const barStep = usableW / barCount;
    const barW = Math.max(3, Math.floor(barStep * 0.62));
    const maxBarH = Math.max(80, viewH * 0.42);
    const baseY = Math.floor(viewH * 0.72);
    const segH = 6;
    const segGap = 3;

    if (hasSignal && analyser && freqData) {
      const binLimit = Math.min(freqData.length, Math.max(barCount, Math.floor(freqData.length * 0.72)));

      for (let i = 0; i < barCount; i++) {
        const bin = Math.min(binLimit - 1, Math.floor((i / barCount) * binLimit));
        const norm = freqData[bin] / 255;
        const barH = norm * maxBarH;

        if (barH > peaks[i]) {
          peaks[i] = barH;
        } else {
          peaks[i] = Math.max(0, peaks[i] - 1.4);
        }

        const x = Math.floor(padX + i * barStep);
        const segments = Math.floor(barH / (segH + segGap));
        const hue = (i / barCount) * 260 + idlePhase * 18;

        ctx.fillStyle = `hsl(${hue % 360}, 78%, 56%)`;
        ctx.globalAlpha = 0.62 + beatFlux * 0.18;
        for (let s = 0; s < segments; s++) {
          const y = baseY - (s + 1) * (segH + segGap);
          ctx.fillRect(x, y, barW, segH);
        }

        if (peaks[i] > 2) {
          ctx.fillStyle = themeColor;
          ctx.globalAlpha = 0.9;
          ctx.fillRect(x, Math.floor(baseY - peaks[i] - 3), barW, 2);
        }
      }

      if (timeData) {
        analyser.getByteTimeDomainData(timeData);
        ctx.save();
        ctx.strokeStyle = themeColor;
        ctx.globalAlpha = 0.75;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        const midY = Math.floor(viewH * 0.46);
        const amp = Math.min(64, viewH * 0.12);
        for (let i = 0; i < timeData.length; i++) {
          const t = i / (timeData.length - 1);
          const x = padX + t * usableW;
          const v = (timeData[i] - 128) / 128;
          const y = midY + v * amp;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      }
      idlePhase += 0.015 + sEnergy * 0.025;
    } else {
      idlePhase += 0.026;
      const waves = [
        { amp: 46, freq: 7, speed: 1.0, hueOff: 0, alpha: 0.55 },
        { amp: 32, freq: 11, speed: -0.75, hueOff: 95, alpha: 0.45 },
        { amp: 22, freq: 16, speed: 1.35, hueOff: 205, alpha: 0.4 },
      ];
      const midY = Math.floor(viewH * 0.5);
      for (const w of waves) {
        ctx.save();
        ctx.strokeStyle = `hsl(${(idlePhase * 22 + w.hueOff) % 360}, 75%, 58%)`;
        ctx.globalAlpha = w.alpha;
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (let x = padX; x <= padX + usableW; x += 6) {
          const t = (x - padX) / usableW;
          const env = Math.sin(t * Math.PI);
          const y = midY + Math.sin(t * w.freq + idlePhase * w.speed) * w.amp * env;
          if (x === padX) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      }
    }

    ctx.globalAlpha = 1;
  }

  // --- ASCII Post-Processing Layer (#ascii) ---

  function getBannerAlpha() {
    if (!titleCardEnabled || !bannerStartMs || (!bannerPrimary && !bannerSecondary)) return 0;
    const elapsed = performance.now() - bannerStartMs;
    if (elapsed < 0 || elapsed >= ASCII_BANNER_TOTAL_MS) return 0;
    if (elapsed < ASCII_BANNER_FADE_IN_MS) {
      return elapsed / ASCII_BANNER_FADE_IN_MS;
    }
    if (elapsed < ASCII_BANNER_FADE_IN_MS + ASCII_BANNER_HOLD_MS) {
      return 1;
    }
    return Math.max(0, 1 - (elapsed - ASCII_BANNER_FADE_IN_MS - ASCII_BANNER_HOLD_MS) / ASCII_BANNER_FADE_OUT_MS);
  }

  function ensureBannerMask(cols, rows, charW, cellH) {
    if (!bannerCtx) return null;
    const aspect = Math.max(0.5, Math.min(3, cellH / Math.max(1, charW)));
    const key = `${cols}x${rows}x${Math.round(aspect * 10)}|${bannerPrimary}|${bannerSecondary}`;
    if (key === bannerCacheKey && bannerData) return bannerData;

    bannerCacheKey = key;
    bannerCanvas.width = cols;
    bannerCanvas.height = rows;
    bannerCtx.setTransform(1, 0, 0, 1, 0, 0);
    bannerCtx.clearRect(0, 0, cols, rows);

    const maxCharsPerLine = Math.max(12, Math.floor(cols * 0.24));
    const lines = [];
    if (bannerPrimary) {
      lines.push(...wrapBannerText(bannerPrimary.toUpperCase(), maxCharsPerLine));
    }
    if (bannerSecondary) {
      lines.push(...wrapBannerText(bannerSecondary.toUpperCase(), maxCharsPerLine).slice(0, 1));
    }
    if (lines.length === 0) {
      bannerData = null;
      return null;
    }

    const logicalH = rows * aspect;
    const maxWidth = cols * 0.86;
    const maxHeight = logicalH * 0.42;
    let size = Math.max(8, Math.min(Math.floor(logicalH * 0.16), Math.floor(maxHeight / lines.length)));

    bannerCtx.setTransform(1, 0, 0, 1 / aspect, 0, 0);
    bannerCtx.textAlign = 'center';
    bannerCtx.textBaseline = 'middle';

    while (size > 7) {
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
    bannerData = bannerCtx.getImageData(0, 0, cols, rows).data;
    return bannerData;
  }

  function measureAsciiMetrics(fontSize) {
    asciiCtx.font = `${fontSize}px ${fontFamily}`;
    const mW = asciiCtx.measureText('MMMMMMMMMM').width / 10;
    const fallbackW = fontSize * 0.6;
    const charW = Math.max(1, mW > 0 ? mW : fallbackW);
    const cellH = Math.max(2, fontSize * 1.05);
    return { charW, cellH };
  }

  /**
   * Verifies via measureText that every glyph in the active charset has uniform monospace width
   * (within +-12% of 'M') so horizontal columns never drift across rows.
   */
  function resolveVerifiedCharset(fontSize, charW) {
    const raw = getRawActiveCharset();
    const key = `${Math.round(fontSize * 10)}|${fontFamily}|${raw}`;
    if (key === cachedCharsetKey) {
      return cachedSafeCharset;
    }
    cachedCharsetKey = key;

    const glyphs = Array.from(raw);
    const verified = [];
    for (let i = 0; i < glyphs.length; i++) {
      const ch = glyphs[i];
      if (ch === ' ') {
        verified.push(ch);
        continue;
      }
      const w = asciiCtx.measureText(ch).width;
      if (w > 0 && Math.abs(w - charW) <= charW * 0.12) {
        verified.push(ch);
      }
    }
    cachedSafeCharset = verified.length >= 4 ? verified.join('') : FALLBACK_CHARSET;
    return cachedSafeCharset;
  }

  function drawAsciiPostProcess(effectiveMode, dtSec, sourceCanvas) {
    const src = sourceCanvas || canvasEl;
    if (!asciiEl || !asciiCtx || !sampleCtx || !src) return;

    if (effectiveMode === 'fluid' || effectiveMode === 'off') {
      asciiEl.hidden = true;
      return;
    }
    asciiEl.hidden = false;

    const MAX_CELLS = 50000;
    let fontSize = resolveEffectiveAsciiFontSize();

    asciiCtx.setTransform(asciiEl.width / viewW, 0, 0, asciiEl.height / viewH, 0, 0);
    asciiCtx.textBaseline = 'top';

    let { charW, cellH } = measureAsciiMetrics(fontSize);
    const rawCols = Math.ceil(viewW / charW);
    const rawRows = Math.ceil(viewH / cellH);
    if (rawCols * rawRows > MAX_CELLS) {
      const scale = Math.sqrt((rawCols * rawRows) / MAX_CELLS);
      fontSize = Math.max(4, fontSize * scale);
      ({ charW, cellH } = measureAsciiMetrics(fontSize));
    }

    const chars = resolveVerifiedCharset(fontSize, charW);
    const charLen = chars.length;

    const cols = Math.max(8, Math.ceil(viewW / charW) + 1);
    const rows = Math.max(6, Math.ceil(viewH / cellH) + 1);
    const totalCells = cols * rows;

    if (sampleCanvas.width !== cols || sampleCanvas.height !== rows) {
      sampleCanvas.width = cols;
      sampleCanvas.height = rows;
    }

    // Tiny offscreen downsample readback (cols x rows, typically ~140x50) — NEVER readback full-screen buffer
    sampleCtx.drawImage(src, 0, 0, src.width, src.height, 0, 0, cols, rows);
    const data = sampleCtx.getImageData(0, 0, cols, rows).data;

    // Pre-allocated temporal luminance & character-index hysteresis buffers (zero per-frame GC churn)
    const gridKey = `${cols}x${rows}|${activeStationSlug}|${chars}`;
    if (prevLumBuf.length < totalCells) {
      prevLumBuf = new Float32Array(totalCells);
      prevCharIdxBuf = new Int16Array(totalCells);
      prevCharIdxBuf.fill(-1);
      prevAsciiGridKey = gridKey;
    } else if (prevAsciiGridKey !== gridKey) {
      prevLumBuf.fill(0, 0, totalCells);
      prevCharIdxBuf.fill(-1, 0, totalCells);
      prevAsciiGridKey = gridKey;
    }

    // Hybrid mode smoothly interpolates between active hybridGlow and zenGlow (~1.2s glide on Zen entry/exit);
    // pure ASCII mode keeps an opaque black backdrop.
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
      const backdropAlpha = Math.max(0.5, Math.min(1, 1 - currentGlow));
      asciiCtx.clearRect(0, 0, viewW, viewH);
      asciiCtx.fillStyle = `rgba(${bgRGB[0]},${bgRGB[1]},${bgRGB[2]},${backdropAlpha.toFixed(3)})`;
      asciiCtx.fillRect(0, 0, viewW, viewH);
    } else {
      asciiCtx.fillStyle = bgColor;
      asciiCtx.fillRect(0, 0, viewW, viewH);
    }

    // Temporal EMA luminance smoothing (frame-rate normalized to 60Hz reference) + adaptive auto-contrast
    const basePersist = Math.max(0.25, Math.min(0.75, Number(activeProfile.asciiPersist) || 0.52));
    const persist = Math.pow(basePersist, Math.min(2.5, Math.max(0.25, dtSec * 60)));
    const invPersist = 1 - persist;

    let lumSum = 0;
    let lumSamples = 0;
    for (let i = 0, p = 0; i < totalCells; i++, p += 4) {
      const rawLum = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) / 255;
      const smoothLum = prevLumBuf[i] * persist + rawLum * invPersist;
      prevLumBuf[i] = smoothLum;
      if ((i & 3) === 0) {
        lumSum += smoothLum;
        lumSamples += 1;
      }
    }
    const instAvgLum = lumSamples > 0 ? lumSum / lumSamples : 0.25;
    frameAvgLum += 0.08 * (instAvgLum - frameAvgLum);

    // Dynamic highlight compression keeps bright frames legible and airy instead of solid '@' walls
    const excessBright = Math.max(0, frameAvgLum - 0.4);
    const highlightKnee = 0.24 + excessBright * 2.3;
    const blackFloor = Math.min(0.32, (activeProfile.blackFloor || 0.11) + excessBright * 0.24);
    const invFloorSpan = 1 / Math.max(0.25, 1 - blackFloor);
    const baseGamma = activeProfile.gamma || 0.88;
    const audioDensityLift = sEnergy * 0.16 + beatFlux * 0.22;
    const effectiveContrast = ((activeProfile.contrast || 1.12) * (1 + audioDensityLift)) / (1 + excessBright * 0.78);

    const useContours = asciiContours;
    const bannerAlpha = !isNarrowViewport() ? getBannerAlpha() : 0;
    const maskData = bannerAlpha > 0.01 ? ensureBannerMask(cols, rows, charW, cellH) : null;

    const tR = themeRGB[0];
    const tG = themeRGB[1];
    const tB = themeRGB[2];
    const tHue = themeHSV[0];
    const tSat = themeHSV[1];
    const avoidMuddyRed = Boolean(activeProfile.avoidMuddyRed);
    const bannerMinIdx = Math.max(1, Math.floor(charLen * 0.45));

    // Per-station saturation-preserving color harmonization + gentle beat-flux accent flare (never strobing)
    const flare = Math.min(0.3, beatFlux * (activeProfile.flareStrength || 0.18));
    const rgbWeight = Math.max(0.2, Math.min(0.9, (activeProfile.colorMix ?? 0.6) * (1 - flare * 0.45)));
    const themeWeight = 1 - rgbWeight;
    const brightScale = Math.min(0.88, 0.7 + sEnergy * 0.08 + flare * 0.18);
    const contourGain = 3.1 + sEnergy * 1.1 + beatFlux * 1.4;

    for (let y = 0; y < rows; y++) {
      const rowOff = y * cols;
      const drawY = y * cellH;
      let runColor = '';
      let runStart = 0;
      let runStr = '';

      for (let x = 0; x < cols; x++) {
        const idx = rowOff + x;
        const p = idx * 4;
        const r = data[p];
        const g = data[p + 1];
        const b = data[p + 2];

        const tAlpha = maskData ? (maskData[p + 3] / 255) * bannerAlpha : 0;
        let ch;
        let cellColor;

        if (tAlpha > 0.16) {
          const lum = prevLumBuf[idx];
          const boosted = Math.min(1, Math.max(Math.pow(lum, 0.85), 0.48 + 0.52 * tAlpha));
          const ci = Math.min(charLen - 1, Math.max(bannerMinIdx, Math.floor(boosted * charLen)));
          prevCharIdxBuf[idx] = ci;
          ch = chars[ci];
          const br = quantizeChannel((tR * 0.82 + r * 0.18) * 0.94);
          const bg = quantizeChannel((tG * 0.82 + g * 0.18) * 0.94);
          const bb = quantizeChannel((tB * 0.82 + b * 0.18) * 0.94);
          cellColor = `rgb(${br},${bg},${bb})`;
        } else {
          let val;
          const lum = prevLumBuf[idx];
          if (useContours) {
            const right = x + 1 < cols ? prevLumBuf[idx + 1] : lum;
            const down = y + 1 < rows ? prevLumBuf[idx + cols] : lum;
            const grad = Math.abs(lum - right) + Math.abs(lum - down);
            const rawC = Math.max(0, grad * contourGain + (lum - blackFloor) * 0.22);
            val = rawC / (1 + highlightKnee * rawC);
          } else {
            const floored = Math.max(0, (lum - blackFloor) * invFloorSpan);
            if (floored <= 0.001) {
              val = 0;
            } else {
              const lifted = Math.pow(floored, baseGamma) * effectiveContrast;
              // Soft highlight compression guards against full-screen '@' saturation
              val = (lifted / (1 + highlightKnee * lifted)) * (1 + highlightKnee * 0.55);
              if (val > 0.999) val = 0.999;
            }
          }

          // Smooth character-index hysteresis prevents boundary flickering between adjacent glyphs
          const scaledIdx = val * charLen;
          const prevCi = prevCharIdxBuf[idx];
          let ci;
          if (val <= 0.001) {
            ci = 0;
          } else if (prevCi >= 0 && prevCi < charLen) {
            if (scaledIdx >= prevCi + 1 + ASCII_CHAR_HYSTERESIS) {
              ci = Math.min(charLen - 1, Math.floor(scaledIdx));
            } else if (scaledIdx < prevCi - ASCII_CHAR_HYSTERESIS) {
              ci = Math.max(0, Math.floor(scaledIdx));
            } else {
              ci = prevCi;
            }
          } else {
            ci = Math.min(charLen - 1, Math.max(0, Math.floor(scaledIdx)));
          }
          prevCharIdxBuf[idx] = ci;
          ch = chars[ci];
          if (ch === ' ') {
            if (runStr) {
              asciiCtx.fillStyle = runColor;
              asciiCtx.fillText(runStr, runStart * charW, drawY);
              runStr = '';
              runColor = '';
            }
            continue;
          }

          // Zero-allocation saturation-preserving HSV/chroma-aware blending (avoids muddy complementary browns)
          const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
          const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
          const delta = maxC - minC;
          const pVal = maxC / 255;
          const pSat = maxC > 0 ? delta / maxC : 0;

          let outH;
          let outS;
          if (pSat < 0.14 || delta < 10) {
            outH = tHue;
            outS = Math.min(1, tSat * (0.48 + 0.52 * themeWeight));
          } else {
            let pHue;
            if (maxC === r) {
              pHue = ((g - b) / delta) % 6;
              if (pHue < 0) pHue += 6;
            } else if (maxC === g) {
              pHue = (b - r) / delta + 2;
            } else {
              pHue = (r - g) / delta + 4;
            }

            if (avoidMuddyRed && (pHue < 1.15 || pHue > 5.45)) {
              pHue = pHue > 0.55 && pHue < 1.15 ? 1.85 : 3.25;
            }

            let dh = tHue - pHue;
            if (dh > 3) dh -= 6;
            else if (dh < -3) dh += 6;

            const pull = Math.abs(dh) > 2.25 ? themeWeight * 0.42 : themeWeight * (1 - pSat * 0.25);
            outH = (pHue + dh * pull) % 6;
            if (outH < 0) outH += 6;
            outS = Math.min(1, Math.max(pSat * 0.94, tSat * (0.5 + 0.5 * themeWeight)));
          }

          const outV = Math.min(1, Math.max(pVal, 0.2) * brightScale);
          const c = outV * outS;
          const xC = c * (1 - Math.abs((outH % 2) - 1));
          const m = outV - c;
          let rr = 0;
          let gg = 0;
          let bb = 0;
          if (outH < 1) {
            rr = c;
            gg = xC;
          } else if (outH < 2) {
            rr = xC;
            gg = c;
          } else if (outH < 3) {
            gg = c;
            bb = xC;
          } else if (outH < 4) {
            gg = xC;
            bb = c;
          } else if (outH < 5) {
            rr = xC;
            bb = c;
          } else {
            rr = c;
            bb = xC;
          }
          const cr = quantizeChannel((rr + m) * 255);
          const cg = quantizeChannel((gg + m) * 255);
          const cb = quantizeChannel((bb + m) * 255);
          cellColor = `rgb(${cr},${cg},${cb})`;
        }

        if (cellColor === runColor) {
          runStr += ch;
        } else {
          if (runStr) {
            asciiCtx.fillStyle = runColor;
            asciiCtx.fillText(runStr, runStart * charW, drawY);
          }
          runColor = cellColor;
          runStart = x;
          runStr = ch;
        }
      }

      if (runStr) {
        asciiCtx.fillStyle = runColor;
        asciiCtx.fillText(runStr, runStart * charW, drawY);
      }
    }
  }

  // --- Main Render Loop ---

  const diagPayload = {
    fps: 60,
    bass: 0,
    mid: 0,
    high: 0,
    beat: 0,
    energy: 0,
    morphX: 0,
    morphY: 0,
    visualEngine: 'procedural',
    mode: 'procedural-webgl2',
  };

  function emitDiagnostics(nowMs) {
    if (!onDiagnostics || nowMs - lastDiagEmitMs < 66) return;
    lastDiagEmitMs = nowMs;
    const m = proceduralEngine ? proceduralEngine.getMorph() : null;
    diagPayload.fps = Math.round(fpsSmooth);
    diagPayload.bass = sBass;
    diagPayload.mid = sMid;
    diagPayload.high = sHigh;
    diagPayload.beat = beatFlux;
    diagPayload.energy = sEnergy;
    diagPayload.morphX = m ? m[0] : 0;
    diagPayload.morphY = m ? m[1] : 0;
    diagPayload.visualEngine = visualEngine;
    diagPayload.mode = resolveRendererModeTag();
    onDiagnostics(diagPayload);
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

    const maxDpr = isNarrowOrTouch() ? 1.5 : 2;
    const curDpr = Math.min(window.devicePixelRatio || 1, maxDpr);
    const curW = Math.max(1, (canvasEl && canvasEl.clientWidth) || window.innerWidth);
    const curH = Math.max(1, (canvasEl && canvasEl.clientHeight) || window.innerHeight);
    if (curDpr !== dpr || curW !== viewW || curH !== viewH) {
      resize();
    }

    const hasSignal = updateAudioBands(dtSec);
    const eff = resolveEffectiveMode();

    if (visualEngine === 'procedural') {
      if (rawDtSec > 0.002 && rawDtSec < 0.5) {
        fpsSmooth += 0.12 * (1 / rawDtSec - fpsSmooth);
      }
      const eng = ensureProceduralEngine();
      const zenActive = document.body.classList.contains('zen-active');
      const srcCanvas = eng.render({
        dtSec,
        bass: sBass,
        mid: sMid,
        high: sHigh,
        beat: beatFlux,
        energy: sEnergy,
        zenActive,
        accentRGB: themeRGB,
        targetCanvas: canvasEl,
        targetCtx: ctx,
        blitToTarget: true,
      });

      if (eff === 'ascii' || eff === 'hybrid') {
        drawAsciiPostProcess(eff, dtSec, srcCanvas);
      }
    } else if (bcViz && bcReady && !bcFailed) {
      // Milkdrop engine: cap render rate to ~28–30 FPS so 120Hz/144Hz monitors never run 2–4x too fast
      const elapsedBc = nowMs - lastBcRenderMs;
      if (lastBcRenderMs === 0 || elapsedBc >= MILKDROP_MIN_FRAME_MS - 1.5) {
        const bcDt = lastBcRenderMs > 0 ? Math.min(0.25, Math.max(0.01, elapsedBc / 1000)) : 0.033;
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
          drawAsciiPostProcess(eff, bcDt, canvasEl);
        }
      }
    } else {
      if (rawDtSec > 0.002 && rawDtSec < 0.5) {
        fpsSmooth += 0.12 * (1 / rawDtSec - fpsSmooth);
      }
      drawFallback2D(hasSignal);
      if (eff === 'ascii' || eff === 'hybrid') {
        drawAsciiPostProcess(eff, dtSec, canvasEl);
      }
    }

    emitDiagnostics(nowMs);
    rafId = window.requestAnimationFrame(drawFrame);
  }

  function syncLoop() {
    syncBodyModeClasses();
    if (enabled && active && !document.hidden) {
      if (visualEngine === 'milkdrop' && audioCtx && !bcViz && !bcFailed) {
        ensureButterchurn();
      } else if (visualEngine === 'procedural') {
        ensureProceduralEngine();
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
    // Use giant ASCII-grid title on desktop in ascii/hybrid modes;
    // use crisp #title-card overlay in fluid mode (desktop + mobile) and on narrow mobile viewports.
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
      const prevEnabled = enabled;
      const prevEngine = visualEngine;
      const prevEff = resolveEffectiveMode();

      enabled = Boolean(s.visualizer);
      visualEngine = s.visualEngine === 'milkdrop' ? 'milkdrop' : 'procedural';
      configuredMode = typeof s.visualMode === 'string' ? s.visualMode : s.asciiFilter === false ? 'fluid' : 'auto';
      flowSpeed =
        typeof s.flowSpeed === 'number' && Number.isFinite(s.flowSpeed)
          ? Math.max(0.4, Math.min(1.8, s.flowSpeed))
          : 1.0;
      hybridGlowOverride = typeof s.hybridGlow === 'number' && Number.isFinite(s.hybridGlow) ? s.hybridGlow : null;
      asciiResolutionOverride =
        typeof s.asciiResolution === 'number' && Number.isFinite(s.asciiResolution)
          ? Math.max(4, Math.min(32, s.asciiResolution))
          : null;
      asciiContours = Boolean(s.asciiContours);
      asciiEdgeText = typeof s.asciiEdgeText === 'string' && s.asciiEdgeText.trim() ? s.asciiEdgeText : '│░▒▓█▓▒░│';
      titleCardEnabled = Boolean(s.titleCard);
      userCustomCharset = typeof s.customCharset === 'string' ? s.customCharset.slice(0, 20) : '';
      cachedCharsetKey = '';

      if (proceduralEngine) {
        proceduralEngine.setFlowSpeed(flowSpeed);
      }

      if (!titleCardEnabled) {
        hideTitleCard();
      }

      syncBodyModeClasses({ snapGlow: true });
      const nextEff = resolveEffectiveMode();
      const engineChanged = visualEngine !== prevEngine;

      if (engineChanged || nextEff !== prevEff) {
        computeVizDimensions();
        syncCanvasModeSize();
      }
      renderEdgeOverlays();

      if (!enabled || visualEngine !== 'milkdrop') {
        if (bcViz || bcReady || bcModulePromise) {
          teardownButterchurn();
        }
      } else if (enabled && visualEngine === 'milkdrop' && audioCtx && !bcViz && !bcFailed) {
        lastBcRenderMs = 0;
        ensureButterchurn();
      }

      if (enabled && visualEngine === 'procedural') {
        const eng = ensureProceduralEngine();
        eng.setFlowSpeed(flowSpeed);
        eng.resize(vizW, vizH);
        if (activeStationSlug && engineChanged) {
          eng.setStation(activeStationSlug, { instant: true });
        }
      }

      if (prevEnabled && !enabled) {
        prevAsciiGridKey = '';
      }

      notifyRendererState();
      syncLoop();
    },

    setStation(slug, { blend = true } = {}) {
      const nextSlug = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
      const changed = nextSlug !== activeStationSlug;
      activeStationSlug = nextSlug;
      activeProfile = getStationVisualProfile(nextSlug);
      cachedCharsetKey = '';

      const prevEff = lastAppliedBodyMode;
      syncBodyModeClasses({ snapGlow: true });
      const nextEff = resolveEffectiveMode();
      if (nextEff !== prevEff) {
        computeVizDimensions();
        syncCanvasModeSize();
      }
      renderEdgeOverlays();

      if (proceduralEngine || visualEngine === 'procedural') {
        const eng = ensureProceduralEngine();
        eng.setStation(nextSlug, { instant: !blend || !changed });
      }

      if (visualEngine === 'milkdrop' && changed && presetMap) {
        presetQueue = buildStationPresetQueue(nextSlug);
        presetIndex = 0;
        if (blend && bcReady && bcViz && !bcFailed) {
          loadNextPreset(activeProfile.blendSec || 3.0);
        }
        restartPresetCycle();
      }
      notifyRendererState();
    },

    onTrackChange() {
      if (!enabled || !active || document.hidden) return;
      const now = performance.now();
      // Anti-churn guard: at least 20s between track-triggered visual transitions
      if (visualEngine === 'procedural') {
        if (lastMorphChangeMs > 0 && now - lastMorphChangeMs < TRACK_CHANGE_COOLDOWN_MS) {
          return;
        }
        const eng = ensureProceduralEngine();
        eng.triggerTrackMorph();
        lastMorphChangeMs = now;
        notifyRendererState();
        return;
      }
      if (bcReady && bcViz && !bcFailed) {
        if (lastPresetChangeMs > 0 && now - lastPresetChangeMs < TRACK_CHANGE_COOLDOWN_MS) {
          return;
        }
        loadNextPreset(Math.min(activeProfile.blendSec || 3.0, 4.0));
        restartPresetCycle();
      }
    },

    setEnabled(val) {
      enabled = Boolean(val);
      if (!enabled) {
        teardownButterchurn();
      } else if (visualEngine === 'milkdrop' && audioCtx && !bcViz && !bcFailed) {
        ensureButterchurn();
      } else if (visualEngine === 'procedural') {
        ensureProceduralEngine();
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
        timeData = new Uint8Array(analyser.fftSize);
        recomputeBandBins();
      } else {
        freqData = null;
        timeData = null;
      }

      if (!audioCtx) {
        teardownButterchurn();
      } else if (visualEngine === 'milkdrop' && ctxChanged && enabled && !bcFailed) {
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

    morphNow() {
      if (visualEngine === 'procedural') {
        const eng = ensureProceduralEngine();
        const target = eng.morphNow(5.0);
        lastMorphChangeMs = performance.now();
        notifyRendererState();
        return target;
      }
      return null;
    },

    nextPreset(blendOverride) {
      if (visualEngine === 'milkdrop' && bcViz && bcReady && !bcFailed) {
        const b = typeof blendOverride === 'number' ? blendOverride : Math.min(activeProfile.blendSec || 2.0, 2.2);
        loadNextPreset(b);
        restartPresetCycle();
      }
    },

    getProceduralDiagnostics() {
      const eng = ensureProceduralEngine();
      return {
        ...eng.compileAllForDiagnostics(),
        activeSlug: eng.getActiveSlug(),
        morph: eng.getMorph(),
        morphTarget: eng.getMorphTarget(),
        milkdropInitialized: Boolean(bcModulePromise || bcViz),
      };
    },

    getRendererState() {
      return buildRendererStateSnapshot();
    },
  };
}
