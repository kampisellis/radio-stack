/* dev.js — hidden Dev Menu (key 'E'): live palette editor, ASCII controls, theme JSON export */

import { getSettings, updateSettings, subscribeSettings } from './settings.js';
import { getStationVisualProfile } from './visualizer.js';
import {
  getCurrentStation,
  getEffectiveStationTheme,
  setStationThemeOverride,
  clearStationThemeOverride,
  applyStationTheme,
} from './state.js';

const HEX6_RE = /^#[0-9a-fA-F]{6}$/;
const HEX_ANY_RE = /^#[0-9a-fA-F]{3,6}$/;

function expandHex(hex) {
  if (!hex || typeof hex !== 'string') return '#000000';
  const trimmed = hex.trim();
  if (HEX6_RE.test(trimmed)) return trimmed.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return '#000000';
}

function isEditableFocused() {
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
}

export function initDevMenu({ onThemeChanged, onNextPreset }) {
  const menu = document.getElementById('dev-menu');
  const titleEl = document.getElementById('dev-menu-title');
  const closeBtn = document.getElementById('dev-close');

  // Color controls (picker + hex input pairs)
  const fields = [
    { key: 'accent', picker: document.getElementById('dev-accent-picker'), text: document.getElementById('dev-accent-hex') },
    { key: 'bg', picker: document.getElementById('dev-bg-picker'), text: document.getElementById('dev-bg-hex') },
    { key: 'menuBg', picker: document.getElementById('dev-menu-bg-picker'), text: document.getElementById('dev-menu-bg-hex') },
    { key: 'menuText', picker: document.getElementById('dev-menu-text-picker'), text: document.getElementById('dev-menu-text-hex') },
  ];

  // Visual / ASCII controls
  const flowSpeedInput = document.getElementById('dev-flow-speed');
  const flowSpeedVal = document.getElementById('dev-flow-speed-val');
  const visualModeSelect = document.getElementById('dev-visual-mode');
  const hybridGlowInput = document.getElementById('dev-hybrid-glow');
  const hybridGlowVal = document.getElementById('dev-hybrid-glow-val');
  const asciiResInput = document.getElementById('dev-ascii-res');
  const asciiResVal = document.getElementById('dev-ascii-res-val');
  const asciiContoursCb = document.getElementById('dev-ascii-contours');
  const asciiCharsetInput = document.getElementById('dev-ascii-charset');
  const edgeTextInput = document.getElementById('dev-edge-text');

  // Live diagnostics meters (strict CSP: native <progress> elements, zero inline style)
  const nextCountdownEl = document.getElementById('dev-next-countdown');
  const asciiTagEl = document.getElementById('dev-ascii-tag');
  const fpsReadoutEl = document.getElementById('dev-fps-readout');
  const meterBass = document.getElementById('dev-meter-bass');
  const meterBassVal = document.getElementById('dev-meter-bass-val');
  const meterMid = document.getElementById('dev-meter-mid');
  const meterMidVal = document.getElementById('dev-meter-mid-val');
  const meterHigh = document.getElementById('dev-meter-high');
  const meterHighVal = document.getElementById('dev-meter-high-val');
  const meterBeat = document.getElementById('dev-meter-beat');
  const meterBeatVal = document.getElementById('dev-meter-beat-val');

  // Status & actions
  const rendererStatusEl = document.getElementById('dev-renderer-status');
  const nextPresetBtn = document.getElementById('dev-next-preset');
  const copyPresetBtn = document.getElementById('dev-copy-preset');
  const resetPaletteBtn = document.getElementById('dev-reset-palette');
  const copyJsonBtn = document.getElementById('dev-copy-json');
  const jsonPreviewEl = document.getElementById('dev-theme-json');

  // Party Mode sync telemetry readouts
  const partyStateEl = document.getElementById('dev-party-state');
  const partyDacEl = document.getElementById('dev-party-dac');
  const partyRttMinEl = document.getElementById('dev-party-rtt-min');
  const partyClockJitterEl = document.getElementById('dev-party-clock-jitter');
  const partyPllErrEl = document.getElementById('dev-party-pll-err');
  const partyResamplePpmEl = document.getElementById('dev-party-resample-ppm');
  const partyHeadroomEl = document.getElementById('dev-party-headroom');
  const partyHwLatencyEl = document.getElementById('dev-party-hw-latency');
  const partyLatencySrcEl = document.getElementById('dev-party-latency-src');
  const partyUserOffsetEl = document.getElementById('dev-party-user-offset');
  const partyUnderrunsEl = document.getElementById('dev-party-underruns');
  const partyResyncsEl = document.getElementById('dev-party-resyncs');
  const partySegmentsEl = document.getElementById('dev-party-segments');

  let lastRendererInfo = null;
  let lastPartySnap = null;
  let lastPartyTel = null;
  let copyPresetTimer = null;

  function currentThemeObject() {
    const st = getCurrentStation();
    const eff = getEffectiveStationTheme(st);
    return {
      accent: expandHex(eff.accent || '#ff2a2a'),
      bg: expandHex(eff.bg || '#000000'),
      menuBg: expandHex(eff.menuBg || '#1a0000'),
      menuText: expandHex(eff.menuText || '#ff2a2a'),
    };
  }

  function renderThemeJSON() {
    if (!jsonPreviewEl) return;
    const st = getCurrentStation();
    const payload = {
      slug: st ? st.slug : 'station',
      theme: currentThemeObject(),
    };
    jsonPreviewEl.textContent = JSON.stringify(payload, null, 2);
  }

  function syncPaletteInputs() {
    const st = getCurrentStation();
    if (titleEl) {
      titleEl.textContent = st ? `DEV_MENU // ${st.name}` : 'DEV_MENU';
    }
    const theme = currentThemeObject();
    for (const f of fields) {
      const val = theme[f.key];
      if (f.picker) f.picker.value = val;
      if (f.text) f.text.value = val;
    }
    renderThemeJSON();
  }

  function syncVisualInputs(s) {
    const st = getCurrentStation();
    const profile = getStationVisualProfile(st ? st.slug : '');

    const spd = typeof s.flowSpeed === 'number' && Number.isFinite(s.flowSpeed) ? s.flowSpeed : 1.0;
    if (flowSpeedInput) flowSpeedInput.value = String(spd);
    if (flowSpeedVal) flowSpeedVal.textContent = `${spd.toFixed(2)}x`;

    if (visualModeSelect) visualModeSelect.value = s.visualMode || 'auto';

    const hasOverride = typeof s.hybridGlow === 'number' && Number.isFinite(s.hybridGlow);
    const displayGlow = hasOverride ? s.hybridGlow : profile.hybridGlow;
    if (hybridGlowInput) hybridGlowInput.value = String(displayGlow);
    if (hybridGlowVal) {
      hybridGlowVal.textContent = hasOverride
        ? `${Math.round(displayGlow * 100)}%`
        : `${Math.round(displayGlow * 100)}%*`;
    }

    const hasResOverride = typeof s.asciiResolution === 'number' && Number.isFinite(s.asciiResolution);
    const displayRes = hasResOverride ? s.asciiResolution : profile.asciiFontSize || 14;
    if (asciiResInput) asciiResInput.value = String(displayRes);
    if (asciiResVal) asciiResVal.textContent = hasResOverride ? `${displayRes}px` : `${displayRes}px*`;
    if (asciiContoursCb) asciiContoursCb.checked = Boolean(s.asciiContours);
    if (asciiCharsetInput && document.activeElement !== asciiCharsetInput) {
      asciiCharsetInput.value = s.customCharset || '';
    }
    if (edgeTextInput && document.activeElement !== edgeTextInput) {
      edgeTextInput.value = s.asciiEdgeText;
    }
  }

  function applyColorChange(key, rawHex) {
    if (!HEX_ANY_RE.test(rawHex)) return;
    const hex = expandHex(rawHex);
    const st = getCurrentStation();
    if (st) {
      setStationThemeOverride(st.slug, { [key]: hex });
      applyStationTheme(st);
    }
    if (onThemeChanged) onThemeChanged();
    renderThemeJSON();
  }

  for (const f of fields) {
    if (f.picker) {
      f.picker.addEventListener('input', () => {
        const val = expandHex(f.picker.value);
        if (f.text) f.text.value = val;
        applyColorChange(f.key, val);
      });
    }
    if (f.text) {
      f.text.addEventListener('input', () => {
        const val = f.text.value.trim();
        if (HEX_ANY_RE.test(val)) {
          const norm = expandHex(val);
          if (f.picker) f.picker.value = norm;
          applyColorChange(f.key, norm);
        }
      });
    }
  }

  if (flowSpeedInput) {
    flowSpeedInput.addEventListener('input', () => {
      const val = Math.round(Math.max(0.4, Math.min(1.8, Number(flowSpeedInput.value) || 1.0)) * 20) / 20;
      if (flowSpeedVal) flowSpeedVal.textContent = `${val.toFixed(2)}x`;
      updateSettings({ flowSpeed: val });
    });
  }

  if (visualModeSelect) {
    visualModeSelect.addEventListener('change', () => {
      updateSettings({ visualMode: visualModeSelect.value });
    });
  }

  if (hybridGlowInput) {
    hybridGlowInput.addEventListener('input', () => {
      const val = Math.round(Math.max(0, Math.min(0.5, Number(hybridGlowInput.value) || 0)) * 100) / 100;
      if (hybridGlowVal) hybridGlowVal.textContent = `${Math.round(val * 100)}%`;
      updateSettings({ hybridGlow: val });
    });
  }

  if (asciiResInput) {
    asciiResInput.addEventListener('input', () => {
      const val = Math.round(Math.max(6, Math.min(32, Number(asciiResInput.value) || 14)) * 2) / 2;
      if (asciiResVal) asciiResVal.textContent = `${val}px`;
      updateSettings({ asciiResolution: val });
    });
  }

  if (asciiContoursCb) {
    asciiContoursCb.addEventListener('change', () => {
      updateSettings({ asciiContours: asciiContoursCb.checked });
    });
  }

  if (asciiCharsetInput) {
    asciiCharsetInput.addEventListener('input', () => {
      const val = asciiCharsetInput.value.slice(0, 20);
      updateSettings({ customCharset: val });
    });
  }

  if (edgeTextInput) {
    edgeTextInput.addEventListener('input', () => {
      const val = edgeTextInput.value.slice(0, 64);
      if (val.trim().length > 0) {
        updateSettings({ asciiEdgeText: val });
      }
    });
  }

  if (nextPresetBtn) {
    nextPresetBtn.addEventListener('click', () => {
      if (onNextPreset) onNextPreset();
    });
  }

  if (copyPresetBtn) {
    copyPresetBtn.addEventListener('click', async () => {
      const st = getCurrentStation();
      const slug = (st && st.slug) || (lastRendererInfo && lastRendererInfo.stationSlug) || 'unknown';
      const preset = (lastRendererInfo && lastRendererInfo.presetName) || 'none';
      const text = `station: ${slug} | preset: ${preset}`;
      let copied = false;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
          copied = true;
        }
      } catch (_) {
        // Fallback below when Clipboard API is unavailable or denied
      }
      if (!copied) {
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          copied = Boolean(document.execCommand('copy'));
          ta.remove();
        } catch (_) {
          // Ignore clipboard errors
        }
      }
      if (copied) {
        copyPresetBtn.textContent = '[ COPIED ]';
        if (copyPresetTimer !== null) window.clearTimeout(copyPresetTimer);
        copyPresetTimer = window.setTimeout(() => {
          copyPresetTimer = null;
          copyPresetBtn.textContent = '[ COPY PRESET ]';
        }, 1400);
      }
    });
  }

  if (resetPaletteBtn) {
    resetPaletteBtn.addEventListener('click', () => {
      const st = getCurrentStation();
      if (!st) return;
      clearStationThemeOverride(st.slug);
      applyStationTheme(st);
      syncPaletteInputs();
      if (onThemeChanged) onThemeChanged();
    });
  }

  if (copyJsonBtn) {
    copyJsonBtn.addEventListener('click', async () => {
      const text = jsonPreviewEl ? jsonPreviewEl.textContent : '';
      if (!text) return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
        } else {
          const ta = document.createElement('textarea');
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        copyJsonBtn.textContent = '[ COPIED JSON ]';
        window.setTimeout(() => {
          copyJsonBtn.textContent = '[ COPY THEME JSON ]';
        }, 1400);
      } catch (_) {
        // Ignore clipboard errors
      }
    });
  }

  function formatSignedMs(val, digits = 2) {
    const n = Number(val) || 0;
    const sign = n > 0 ? '+' : '';
    return `${sign}${n.toFixed(digits)}ms`;
  }

  function renderPartyTelemetry() {
    const snap = lastPartySnap;
    const tel = lastPartyTel || (snap && snap.telemetry) || null;
    const active = Boolean(snap && snap.active);

    if (partyStateEl) {
      if (!active) {
        partyStateEl.textContent = 'STATE: IDLE';
      } else {
        const stLabel = (snap.resyncing ? 'RESYNCING' : snap.status || 'active').toUpperCase();
        const slugPart = snap.station ? ` (${snap.station})` : '';
        partyStateEl.textContent = `STATE: ${stLabel}${slugPart}`;
      }
    }
    if (partyDacEl) {
      const sr = snap && Number(snap.sampleRate) > 0 ? Math.round(Number(snap.sampleRate)) : 0;
      partyDacEl.textContent = sr > 0 ? `DAC: ${sr} Hz` : 'DAC: -- Hz';
    }

    const userOffset = snap && Number.isFinite(Number(snap.userCalibMs))
      ? Math.round(Number(snap.userCalibMs))
      : tel && Number.isFinite(Number(tel.userCalibMs))
        ? Math.round(Number(tel.userCalibMs))
        : 0;
    if (partyUserOffsetEl) {
      partyUserOffsetEl.textContent = `${userOffset > 0 ? '+' : ''}${userOffset}ms`;
    }

    if (!active || !tel) {
      if (partyRttMinEl) partyRttMinEl.textContent = '--';
      if (partyClockJitterEl) partyClockJitterEl.textContent = '--';
      if (partyPllErrEl) partyPllErrEl.textContent = '--';
      if (partyResamplePpmEl) partyResamplePpmEl.textContent = '--';
      if (partyHeadroomEl) partyHeadroomEl.textContent = '--';
      if (partyHwLatencyEl) partyHwLatencyEl.textContent = '--';
      if (partyLatencySrcEl) partyLatencySrcEl.textContent = '--';
      if (partyUnderrunsEl) partyUnderrunsEl.textContent = '0';
      if (partyResyncsEl) partyResyncsEl.textContent = '0';
      if (partySegmentsEl) partySegmentsEl.textContent = '0';
      return;
    }

    if (partyRttMinEl) {
      partyRttMinEl.textContent = Number.isFinite(tel.rttMinMs) && tel.rttMinMs > 0 ? `${tel.rttMinMs.toFixed(1)}ms` : '--';
    }
    if (partyClockJitterEl) {
      partyClockJitterEl.textContent = Number.isFinite(tel.clockJitterMs) ? `${tel.clockJitterMs.toFixed(2)}ms` : '--';
    }
    if (partyPllErrEl) {
      partyPllErrEl.textContent = formatSignedMs(tel.pllErrMs, 2);
    }
    if (partyResamplePpmEl) {
      const ppm = Math.round(Number(tel.resamplePpm) || 0);
      partyResamplePpmEl.textContent = `${ppm > 0 ? '+' : ''}${ppm}ppm`;
    }
    if (partyHeadroomEl) {
      partyHeadroomEl.textContent = `${Math.round(Number(tel.bufferHeadroomMs) || 0)}ms`;
    }
    if (partyHwLatencyEl) {
      partyHwLatencyEl.textContent = Number.isFinite(tel.hwLatencyMs) ? `${tel.hwLatencyMs.toFixed(1)}ms` : '--';
    }
    if (partyLatencySrcEl) {
      partyLatencySrcEl.textContent = tel.latencySource || (snap && snap.latencySource) || '--';
    }
    if (partyUnderrunsEl) {
      partyUnderrunsEl.textContent = String(Number(tel.underruns) || 0);
    }
    if (partyResyncsEl) {
      partyResyncsEl.textContent = String(Number(tel.resyncs) || 0);
    }
    if (partySegmentsEl) {
      partySegmentsEl.textContent = String(Number(tel.segmentsDecoded) || 0);
    }
  }

  function open() {
    if (!menu) return;
    syncPaletteInputs();
    syncVisualInputs(getSettings());
    renderPartyTelemetry();
    menu.hidden = false;
  }

  function close() {
    if (!menu) return;
    menu.hidden = true;
  }

  function toggle() {
    if (!menu) return;
    if (menu.hidden) open();
    else close();
  }

  if (closeBtn) {
    closeBtn.addEventListener('click', close);
  }

  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && menu && !menu.hidden) {
      close();
      return;
    }
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.key !== 'e' && ev.key !== 'E') return;
    if (isEditableFocused()) return;
    ev.preventDefault();
    toggle();
  });

  subscribeSettings((next) => syncVisualInputs(next));
  syncVisualInputs(getSettings());

  return {
    open,
    close,
    isOpen: () => Boolean(menu && !menu.hidden),
    refreshStation: () => {
      syncPaletteInputs();
      syncVisualInputs(getSettings());
    },
    updateDiagnostics(diag) {
      if (!menu || menu.hidden || !diag) return;
      if (nextCountdownEl) {
        if (diag.engine === 'butterchurn' && typeof diag.nextSwapSec === 'number') {
          nextCountdownEl.textContent = `NEXT: ${diag.nextSwapSec}s`;
        } else if (diag.engine === 'fallback') {
          nextCountdownEl.textContent = 'NEXT: FALLBACK';
        } else {
          nextCountdownEl.textContent = 'NEXT: --s';
        }
      }
      if (asciiTagEl) {
        asciiTagEl.textContent = diag.asciiBackend === 'webgl2-gpu-ascii' ? 'GPU ASCII' : '2D ASCII';
      }
      if (fpsReadoutEl) {
        fpsReadoutEl.textContent = `${Math.max(0, Math.round(diag.fps || 0))} FPS`;
      }
      const bass = Math.max(0, Math.min(1, Number(diag.bass) || 0));
      const mid = Math.max(0, Math.min(1, Number(diag.mid) || 0));
      const high = Math.max(0, Math.min(1, Number(diag.high) || 0));
      const beat = Math.max(0, Math.min(1, Number(diag.beat) || 0));
      if (meterBass) meterBass.value = bass;
      if (meterBassVal) meterBassVal.textContent = `${Math.round(bass * 100)}%`;
      if (meterMid) meterMid.value = mid;
      if (meterMidVal) meterMidVal.textContent = `${Math.round(mid * 100)}%`;
      if (meterHigh) meterHigh.value = high;
      if (meterHighVal) meterHighVal.textContent = `${Math.round(high * 100)}%`;
      if (meterBeat) meterBeat.value = beat;
      if (meterBeatVal) meterBeatVal.textContent = `${Math.round(beat * 100)}%`;
    },
    updateRendererStatus(info) {
      lastRendererInfo = info || null;
      if (!rendererStatusEl || !info) return;
      const {
        engine,
        fallbackReason,
        asciiBackend,
        effectiveMode,
        configuredMode,
        profileLabel,
        targetFps,
        hybridGlow,
        zenGlow,
        asciiFontSize,
        deckPos,
        deckSize,
        poolSize,
        nextSwapSec,
        presetName,
      } = info;
      const asciiTag = asciiBackend === 'webgl2-gpu-ascii' ? ' + GPU-ASCII' : ' + 2D-ASCII';
      const engineLabel =
        engine === 'butterchurn'
          ? `ENGINE: butterchurn (${targetFps || 28}fps${asciiTag})`
          : engine === 'fallback'
            ? `ENGINE: fallback (${fallbackReason || 'WebGL/WASM unavailable'})`
            : engine === 'loading'
              ? 'ENGINE: loading...'
              : 'ENGINE: off';
      const glowPart =
        effectiveMode === 'hybrid'
          ? ` (${Math.round((hybridGlow || 0) * 100)}%→${Math.round((zenGlow || hybridGlow || 0) * 100)}% zen)`
          : '';
      const gridPart = effectiveMode === 'ascii' || effectiveMode === 'hybrid' ? ` ${asciiFontSize || 13.5}px` : '';
      const cfgPart = configuredMode === 'auto' ? ' [auto]' : '';
      const profilePart = profileLabel
        ? ` | ${profileLabel}: ${effectiveMode || 'off'}${glowPart}${gridPart}${cfgPart}`
        : '';
      const total = deckSize || poolSize || 0;
      const posPart = deckPos && total ? `[${deckPos}/${total}] ` : total ? `[0/${total}] ` : '';
      const presetPart = presetName ? `\nPreset ${posPart}${presetName}` : '';
      rendererStatusEl.textContent = `${engineLabel}${profilePart}${presetPart}`;
      if (nextCountdownEl && engine === 'butterchurn' && typeof nextSwapSec === 'number') {
        nextCountdownEl.textContent = `NEXT: ${nextSwapSec}s`;
      }
    },
    updatePartyTelemetry(snap, tel) {
      if (snap) lastPartySnap = snap;
      if (tel) lastPartyTel = tel;
      if (menu && !menu.hidden) {
        renderPartyTelemetry();
      }
    },
  };
}
