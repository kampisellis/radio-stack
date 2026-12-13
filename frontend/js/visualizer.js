/* visualizer.js — Butterchurn WASM (onlyUseWASM: true) + 2D spectrum fallback + #ascii post-processing + edge overlays + title card */

const PRESET_CYCLE_MS = 32000;
const PRESET_BLEND_SEC = 2.6;
const TITLE_CARD_DURATION_MS = 6500;
const ASCII_BANNER_FADE_IN_MS = 550;
const ASCII_BANNER_HOLD_MS = 5800;
const ASCII_BANNER_FADE_OUT_MS = 1200;
const ASCII_BANNER_TOTAL_MS = ASCII_BANNER_FADE_IN_MS + ASCII_BANNER_HOLD_MS + ASCII_BANNER_FADE_OUT_MS;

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
}) {
  const ctx = canvasEl ? canvasEl.getContext('2d') : null;
  const asciiCtx = asciiEl ? asciiEl.getContext('2d') : null;

  const sampleCanvas = document.createElement('canvas');
  const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

  const bannerCanvas = document.createElement('canvas');
  const bannerCtx = bannerCanvas.getContext('2d', { willReadFrequently: true });

  // Playback & settings state
  let enabled = false;
  let active = false;
  let asciiFilter = true;
  let asciiResolution = 10;
  let asciiContours = false;
  let asciiEdgeText = '│░▒▓█▓▒░│';
  let titleCardEnabled = true;
  let charset = ' .:-=+*#%@';

  // Web Audio references
  let audioCtx = null;
  let analyser = null;
  let sourceNode = null;
  let freqData = null;
  let timeData = null;
  let peaks = [];

  // Butterchurn WASM state
  let bcModulePromise = null;
  let bcFailed = false;
  let bcViz = null;
  let bcBoundAudioCtx = null;
  let bcReady = false;
  let bcInitToken = 0;
  let presetMap = null;
  let presetQueue = [];
  let presetIndex = 0;
  let currentPresetName = '';
  let presetCycleTimer = null;

  // Dimensions & styling
  let themeColor = '#ff2a2a';
  let themeRGB = [255, 42, 42];
  let bgColor = '#000000';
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
  let bannerData = null;

  function notifyRendererState() {
    if (!onRendererStateChange) return;
    let mode = 'off';
    if (enabled) {
      if (bcReady && bcViz && !bcFailed) {
        mode = 'butterchurn-wasm';
      } else if (bcFailed) {
        mode = '2d-fallback';
      } else {
        mode = '2d-loading';
      }
    }
    onRendererStateChange({
      mode,
      presetName: currentPresetName,
      asciiFilter,
    });
  }

  function refreshColors() {
    const styles = window.getComputedStyle(document.documentElement);
    themeColor = (styles.getPropertyValue('--theme-color') || '#ff2a2a').trim();
    themeRGB = parseHexColor(themeColor);
    bgColor = (styles.getPropertyValue('--bg-color') || '#000000').trim();
    const f = (styles.getPropertyValue('--font-mono') || 'monospace').trim();
    if (f) fontFamily = f;
  }

  function computeVizDimensions() {
    const scale = Math.min(1, 1280 / Math.max(1, viewW), 720 / Math.max(1, viewH));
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
      const targetW = Math.max(1, Math.floor(viewW * dpr));
      const targetH = Math.max(1, Math.floor(viewH * dpr));
      if (canvasEl.width !== targetW || canvasEl.height !== targetH) {
        canvasEl.width = targetW;
        canvasEl.height = targetH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  function renderEdgeOverlays() {
    const show = Boolean(asciiContours);
    if (edgeLeftEl) edgeLeftEl.hidden = !show;
    if (edgeRightEl) edgeRightEl.hidden = !show;
    if (!show) return;

    const pattern = (asciiEdgeText && asciiEdgeText.trim()) || '│░▒▓█▓▒░│';
    const lineH = 16;
    const rows = Math.max(12, Math.ceil(viewH / lineH) + 2);
    const chars = Array.from(pattern);

    // Build crisp vertical contour strip repeating the custom edge pattern cleanly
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
    if (asciiEl) {
      asciiEl.hidden = !enabled || !asciiFilter;
    }
  }

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    viewW = Math.max(1, (asciiEl && asciiEl.clientWidth) || window.innerWidth);
    viewH = Math.max(1, (asciiEl && asciiEl.clientHeight) || window.innerHeight);
    computeVizDimensions();

    syncCanvasModeSize();

    if (asciiEl && asciiCtx) {
      asciiEl.width = Math.max(1, Math.round(viewW * dpr));
      asciiEl.height = Math.max(1, Math.round(viewH * dpr));
      asciiCtx.setTransform(asciiEl.width / viewW, 0, 0, asciiEl.height / viewH, 0, 0);
    }

    renderEdgeOverlays();

    if (!enabled || !active) {
      clearVisuals();
    }
  }

  // --- Butterchurn WASM Loader & Lifecycle ---

  function stopPresetCycle() {
    if (presetCycleTimer !== null) {
      window.clearInterval(presetCycleTimer);
      presetCycleTimer = null;
    }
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

  async function loadNextPreset(blendTime = PRESET_BLEND_SEC) {
    if (!bcViz || !presetMap || presetQueue.length === 0) return false;
    const token = bcInitToken;
    for (let tries = 0; tries < 5; tries++) {
      const name = presetQueue[presetIndex % presetQueue.length];
      presetIndex = (presetIndex + 1) % presetQueue.length;
      const preset = presetMap[name];
      if (!preset || !Object.prototype.hasOwnProperty.call(preset, 'init_eqs_eel')) {
        continue;
      }
      try {
        await bcViz.loadPreset(preset, blendTime);
        if (token !== bcInitToken) return false;
        currentPresetName = name;
        notifyRendererState();
        return true;
      } catch (_) {
        // Try another preset if one fails WASM compilation
      }
    }
    return false;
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
      const names = Object.keys(presets).filter(
        (k) => presets[k] && Object.prototype.hasOwnProperty.call(presets[k], 'init_eqs_eel'),
      );
      if (names.length === 0) {
        throw new Error('No WASM-compatible presets available');
      }
      presetQueue = shuffleArray(names);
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

      const tapNode = sourceNode || analyser;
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

      stopPresetCycle();
      presetCycleTimer = window.setInterval(() => {
        if (enabled && active && !document.hidden && bcReady && bcViz) {
          loadNextPreset(PRESET_BLEND_SEC);
        }
      }, PRESET_CYCLE_MS);
    } catch (err) {
      if (token !== bcInitToken) return;
      bcFailed = true;
      teardownButterchurn();
      // Graceful fallback to 2D canvas spectrum
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[visualizer] Butterchurn WASM unavailable, using 2D fallback:', err && err.message ? err.message : err);
      }
    }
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

  function drawFallback2D() {
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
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

    let hasSignal = false;
    if (analyser && freqData) {
      analyser.getByteFrequencyData(freqData);
      for (let i = 0; i < freqData.length; i++) {
        if (freqData[i] > 2) {
          hasSignal = true;
          break;
        }
      }
    }

    if (hasSignal && analyser && freqData) {
      const binLimit = Math.min(freqData.length, Math.max(barCount, Math.floor(freqData.length * 0.75)));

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
        ctx.globalAlpha = 0.62;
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
      idlePhase += 0.015;
    } else {
      idlePhase += 0.028;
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

  function isNarrowViewport() {
    return viewW <= 768;
  }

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

    // Compensate for non-square monospace cells (cellH > charW) so ASCII letters render with natural proportions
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

  function drawAsciiPostProcess() {
    if (!asciiEl || !asciiCtx || !sampleCtx || !canvasEl) return;

    if (!asciiFilter) {
      asciiEl.hidden = true;
      return;
    }
    asciiEl.hidden = false;

    const chars = charset && charset.length > 0 ? charset : ' .:-=+*#%@';
    const charLen = chars.length;

    // Scale effective fontSize up (never truncate cols/rows) if extreme resolution exceeds cell budget,
    // guaranteeing 100% edge-to-edge coverage across any viewport size, zoom, or DPR.
    const MAX_CELLS = 50000;
    let fontSize = Math.max(4, asciiResolution * 1.15);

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

    const cols = Math.max(8, Math.ceil(viewW / charW) + 1);
    const rows = Math.max(6, Math.ceil(viewH / cellH) + 1);

    if (sampleCanvas.width !== cols || sampleCanvas.height !== rows) {
      sampleCanvas.width = cols;
      sampleCanvas.height = rows;
    }

    sampleCtx.drawImage(canvasEl, 0, 0, canvasEl.width, canvasEl.height, 0, 0, cols, rows);
    const data = sampleCtx.getImageData(0, 0, cols, rows).data;

    asciiCtx.fillStyle = bgColor;
    asciiCtx.fillRect(0, 0, viewW, viewH);

    const useContours = asciiContours;
    const bannerAlpha = !isNarrowViewport() ? getBannerAlpha() : 0;
    const maskData = bannerAlpha > 0.01 ? ensureBannerMask(cols, rows, charW, cellH) : null;

    // Precompute luminance grid when contours are active
    const lumGrid = useContours ? new Float32Array(cols * rows) : null;
    if (useContours) {
      for (let i = 0, p = 0; i < cols * rows; i++, p += 4) {
        lumGrid[i] = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) / 255;
      }
    }

    const tR = themeRGB[0];
    const tG = themeRGB[1];
    const tB = themeRGB[2];
    const bannerMinIdx = Math.max(1, Math.floor(charLen * 0.45));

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
          const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
          const boosted = Math.min(1, Math.max(Math.pow(lum, 0.85), 0.48 + 0.52 * tAlpha));
          const ci = Math.min(charLen - 1, Math.max(bannerMinIdx, Math.floor(boosted * charLen)));
          ch = chars[ci];
          // Form track title in station's dominant color with subtle visualizer shimmer
          const br = quantizeChannel((tR * 0.8 + r * 0.2) * 0.94);
          const bg = quantizeChannel((tG * 0.8 + g * 0.2) * 0.94);
          const bb = quantizeChannel((tB * 0.8 + b * 0.2) * 0.94);
          cellColor = `rgb(${br},${bg},${bb})`;
        } else {
          let val;
          if (useContours) {
            const lum = lumGrid[idx];
            const right = x + 1 < cols ? lumGrid[idx + 1] : lum;
            const down = y + 1 < rows ? lumGrid[idx + cols] : lum;
            const grad = Math.abs(lum - right) + Math.abs(lum - down);
            val = Math.min(1, grad * 3.1 + lum * 0.25);
          } else {
            const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
            val = Math.pow(lum, 0.85);
          }
          const ci = Math.min(charLen - 1, Math.max(0, Math.floor(val * charLen)));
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
          // Multi-color Butterchurn RGB subtly harmonized with station theme & luminance-capped
          // so the visualization adds rich color without overpowering the dominant UI chrome.
          const cr = quantizeChannel((r * 0.76 + tR * 0.24) * 0.72);
          const cg = quantizeChannel((g * 0.76 + tG * 0.24) * 0.72);
          const cb = quantizeChannel((b * 0.76 + tB * 0.24) * 0.72);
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

  function drawFrame() {
    if (!enabled || !active || document.hidden || !ctx) {
      rafId = null;
      return;
    }

    // Catch browser zoom / DPR / viewport changes automatically even without a window resize event
    const curDpr = Math.min(window.devicePixelRatio || 1, 2);
    const curW = Math.max(1, (asciiEl && asciiEl.clientWidth) || window.innerWidth);
    const curH = Math.max(1, (asciiEl && asciiEl.clientHeight) || window.innerHeight);
    if (curDpr !== dpr || curW !== viewW || curH !== viewH) {
      resize();
    }

    if (bcViz && bcReady && !bcFailed) {
      try {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        bcViz.render();
      } catch (err) {
        bcFailed = true;
        teardownButterchurn();
        drawFallback2D();
      }
    } else {
      drawFallback2D();
    }

    drawAsciiPostProcess();

    rafId = window.requestAnimationFrame(drawFrame);
  }

  function syncLoop() {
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

    // Arm giant ASCII track banner rendered directly inside the #ascii visualization on desktop.
    // On narrow/mobile viewports (<= 768px) where the ASCII grid has too few columns for legible
    // large glyphs, fall back to the crisp high-contrast monospace #title-card overlay instead.
    const useAsciiBanner = enabled && asciiFilter && !isNarrowViewport();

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
    // Force reflow via class toggle on next animation frame for clean CSS fade-in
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
      enabled = Boolean(s.visualizer);
      asciiFilter = Boolean(s.asciiFilter);
      asciiResolution = Math.max(2, Math.min(32, Math.round(Number(s.asciiResolution) || 10)));
      asciiContours = Boolean(s.asciiContours);
      asciiEdgeText = typeof s.asciiEdgeText === 'string' && s.asciiEdgeText.trim() ? s.asciiEdgeText : '│░▒▓█▓▒░│';
      titleCardEnabled = Boolean(s.titleCard);
      charset = typeof s.customCharset === 'string' && s.customCharset.length > 0 ? s.customCharset.slice(0, 20) : ' .:-=+*#%@';

      if (!titleCardEnabled) {
        hideTitleCard();
      }
      renderEdgeOverlays();

      if (prevEnabled && !enabled) {
        teardownButterchurn();
      } else if (enabled && audioCtx && !bcViz && !bcFailed) {
        ensureButterchurn();
      }

      if (asciiEl) {
        asciiEl.hidden = !enabled || !asciiFilter;
      }

      notifyRendererState();
      syncLoop();
    },

    setEnabled(val) {
      enabled = Boolean(val);
      if (!enabled) {
        teardownButterchurn();
      } else if (audioCtx && !bcViz && !bcFailed) {
        ensureButterchurn();
      }
      notifyRendererState();
      syncLoop();
    },

    setActive(val) {
      active = Boolean(val);
      syncLoop();
    },

    setAudioGraph({ context, analyser: nextAnalyser, source }) {
      const ctxChanged = audioCtx !== (context || null);
      audioCtx = context || null;
      analyser = nextAnalyser || null;
      sourceNode = source || null;

      if (analyser) {
        freqData = new Uint8Array(analyser.frequencyBinCount);
        timeData = new Uint8Array(analyser.fftSize);
      } else {
        freqData = null;
        timeData = null;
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

    nextPreset() {
      if (bcViz && bcReady && !bcFailed) {
        loadNextPreset(1.6);
      }
    },

    getRendererState() {
      return {
        mode: !enabled ? 'off' : bcReady && bcViz && !bcFailed ? 'butterchurn-wasm' : bcFailed ? '2d-fallback' : '2d-loading',
        presetName: currentPresetName,
        asciiFilter,
      };
    },
  };
}
