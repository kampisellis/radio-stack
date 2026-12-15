/* main.js — application entrypoint wiring state, SSE, audio, Butterchurn WASM + ASCII visualizer, Zen Mode, Dev Menu, and UI */

import { getSettings, subscribeSettings, isTouchDevice } from './settings.js';
import {
  state,
  fetchState,
  hydrateState,
  getCurrentStation,
  getEffectiveStationTheme,
  applyStationTheme,
  saveStationSlug,
  isHintDismissed,
  dismissHint,
  applyListenersUpdate,
  applyTrackUpdate,
  appendChatMessage,
  removeChatMessage,
  clearChatMessages,
  prependHeartItem,
  clearHearts,
  formatTrackShort,
} from './state.js';
import { createSSEClient } from './sse.js';
import { createAudioEngine } from './audio.js';
import { createPartyController } from './party.js';
import { createVisualizer, getStationVisualProfile } from './visualizer.js';
import { createZenController } from './zen.js';
import { initDevMenu } from './dev.js';
import { initPanels } from './panels.js';
import { initTrackbar } from './trackbar.js';
import { initReportModal } from './report.js';
import { initAboutModal } from './about.js';

const channelSelector = document.getElementById('channel-selector');
const currentChannelBtn = document.getElementById('current-channel');
const currentChannelName = document.getElementById('current-channel-name');
const channelDropdown = document.getElementById('channel-dropdown');
const tutorialTooltip = document.getElementById('tutorial-tooltip');
const partyToggleBtn = document.getElementById('party-toggle');
const partyHud = document.getElementById('party-hud');
const partyStatusBadge = document.getElementById('party-status-badge');
const partyWakeLockBadge = document.getElementById('party-wakelock-badge');
const partyExitBtn = document.getElementById('party-exit-btn');
const partyRecoveryRow = document.getElementById('party-recovery-row');
const partyResumeBtn = document.getElementById('party-resume-btn');
const partyReconnectBtn = document.getElementById('party-reconnect-btn');
const partyOffsetReadout = document.getElementById('party-offset-readout');
const partyPresetSpeakerBtn = document.getElementById('party-preset-speaker');
const partyPresetBtBtn = document.getElementById('party-preset-bt');
const partyShareBtn = document.getElementById('party-share-btn');
const partyAudioResetBtn = document.getElementById('party-audio-reset-btn');
const partyErrorBar = document.getElementById('party-error-bar');
const partyNudgeBtns = partyHud ? Array.from(partyHud.querySelectorAll('.party-nudge-btn')) : [];

const splashScreen = document.getElementById('splash-screen');
const splashTitle = document.getElementById('splash-title');
const splashText = document.getElementById('splash-text');
const pauseMessage = document.getElementById('pause-message');

const liveDot = document.getElementById('live-dot');
const listenersCount = document.getElementById('listeners-count');
const listenersLocalCount = document.getElementById('listeners-local-count');
const listenersLocalName = document.getElementById('listeners-local-name');
const streamStatusBadge = document.getElementById('stream-status-badge');

const aboutSiteTitle = document.getElementById('about-site-title');
const aboutFooterStatus = document.getElementById('about-footer-status');

const canvasEl = document.getElementById('canvas');
const asciiEl = document.getElementById('ascii');
const asciiLeftEl = document.getElementById('ascii-left');
const asciiRightEl = document.getElementById('ascii-right');
const titleCardEl = document.getElementById('title-card');
const titleCardStationEl = document.getElementById('title-card-station');
const titleCardArtistEl = document.getElementById('title-card-artist');
const titleCardTrackEl = document.getElementById('title-card-track');
const audioSlot = document.getElementById('audio-slot');

let splashDismissed = false;
let devMenu = null;
let partyErrorTimer = null;
let partyShareTimer = null;
let partyHudHover = false;
let partyHudHoldUntil = 0;

// Optional deep-link ?party=<slug> (or ?party) arms Party Mode on the splash unlock gesture
const urlParams = new URLSearchParams(window.location.search);
let pendingPartyAutoJoin = urlParams.has('party');
const requestedPartySlug = (urlParams.get('party') || '').trim().toLowerCase();
const touchDevice = isTouchDevice();

const visualizer = createVisualizer({
  canvasEl,
  asciiEl,
  edgeLeftEl: asciiLeftEl,
  edgeRightEl: asciiRightEl,
  titleCardEl,
  titleCardStationEl,
  titleCardArtistEl,
  titleCardTrackEl,
  onRendererStateChange: (info) => {
    if (devMenu) devMenu.updateRendererStatus(info);
  },
  onDiagnostics: (diag) => {
    if (devMenu) devMenu.updateDiagnostics(diag);
  },
});

const audio = createAudioEngine({
  slotEl: audioSlot,
  onStatusChange: (status) => {
    trackbar.renderPlayState(status);
    renderStreamStatus(status);
    if (splashDismissed) {
      visualizer.setActive(true);
    }
  },
  onAudioGraphChange: (graph) => {
    visualizer.setAudioGraph(graph);
  },
});

function clearPartyErrorTimer() {
  if (partyErrorTimer !== null) {
    window.clearTimeout(partyErrorTimer);
    partyErrorTimer = null;
  }
}

function formatOffsetMs(ms) {
  const n = Math.round(Number(ms) || 0);
  return `${n > 0 ? '+' : ''}${n}ms`;
}

function renderPartyUI(snap, tel) {
  const isOn = Boolean(snap && snap.active);
  if (partyToggleBtn) {
    partyToggleBtn.classList.toggle('party-active', isOn);
    partyToggleBtn.setAttribute('aria-pressed', String(isOn));
    partyToggleBtn.textContent = isOn ? '[ PARTY: ON ]' : '[ PARTY ]';
  }
  document.body.classList.toggle('party-mode-active', isOn);

  const t = tel || (snap && snap.telemetry) || party.getTelemetry();
  if (devMenu) {
    devMenu.updatePartyTelemetry(snap || party.getStateSnapshot(), t);
  }

  if (!isOn) {
    if (partyHud) partyHud.hidden = true;
    document.body.classList.remove('party-needs-recovery');
    if (partyErrorBar) {
      if (snap && snap.status === 'error') {
        partyErrorBar.textContent = `PARTY: ${snap.detail || 'unavailable'}`;
        partyErrorBar.hidden = false;
      } else {
        partyErrorBar.hidden = true;
        partyErrorBar.textContent = '';
      }
    }
    return;
  }

  if (partyErrorBar) {
    partyErrorBar.hidden = true;
    partyErrorBar.textContent = '';
  }

  if (!partyHud) return;
  partyHud.hidden = false;

  const ctxState = snap.audioContextState || 'none';
  const needsRecovery = ctxState === 'interrupted' || ctxState === 'suspended';
  document.body.classList.toggle('party-needs-recovery', needsRecovery);

  if (partyRecoveryRow) {
    partyRecoveryRow.hidden = !needsRecovery;
  }
  if (partyAudioResetBtn) {
    partyAudioResetBtn.hidden = needsRecovery;
  }

  if (partyStatusBadge) {
    const isResync = Boolean(snap.resyncing || snap.status === 'reconnecting');
    partyStatusBadge.classList.remove('is-pending', 'is-resyncing');
    if (needsRecovery) {
      partyStatusBadge.textContent = 'AUDIO PAUSED';
      partyStatusBadge.classList.add('is-resyncing');
    } else if (isResync) {
      partyStatusBadge.textContent = 'RESYNCING';
      partyStatusBadge.classList.add('is-resyncing');
    } else if (snap.status === 'playing' && t) {
      const absErr = Math.abs(Number(t.pllErrMs) || 0);
      partyStatusBadge.textContent = `SYNC ±${absErr.toFixed(1)} ms`;
    } else {
      partyStatusBadge.textContent = 'CONNECTING';
      partyStatusBadge.classList.add('is-pending');
    }
  }

  if (partyWakeLockBadge) {
    const awake = snap.wakeLockState === 'active';
    partyWakeLockBadge.textContent = awake ? 'AWAKE' : 'LOCK OFF';
    partyWakeLockBadge.classList.toggle('is-awake', awake);
  }

  const calib = Number.isFinite(Number(snap.userCalibMs)) ? Math.round(Number(snap.userCalibMs)) : party.getUserCalibMs();
  if (partyOffsetReadout) {
    partyOffsetReadout.textContent = `OFFSET: ${formatOffsetMs(calib)}`;
  }
  if (partyPresetSpeakerBtn) {
    partyPresetSpeakerBtn.classList.toggle('active', calib === 0);
    partyPresetSpeakerBtn.setAttribute('aria-pressed', String(calib === 0));
  }
  if (partyPresetBtBtn) {
    partyPresetBtBtn.classList.toggle('active', calib === 180);
    partyPresetBtBtn.setAttribute('aria-pressed', String(calib === 180));
  }
}

const party = createPartyController({
  audio,
  onStateChange: (snap) => {
    if (snap.status !== 'error') {
      clearPartyErrorTimer();
    }
    if (snap.active) {
      if (snap.status === 'playing') {
        audio.setPartyPlaybackStatus('playing');
      } else if (snap.status === 'reconnecting') {
        audio.setPartyPlaybackStatus('reconnecting');
      } else {
        audio.setPartyPlaybackStatus('connecting');
      }
      visualizer.setPartyClock(snap.clockSynced ? () => party.getServerWallMs() : null);
    } else {
      visualizer.setPartyClock(null);
    }
    renderPartyUI(snap);
    trackbar.updateProgress();
  },
  onTelemetry: (tel) => {
    renderPartyUI(party.getStateSnapshot(), tel);
  },
  onError: (msg) => {
    clearPartyErrorTimer();
    renderPartyUI({ active: party.isActive(), status: 'error', detail: msg });
    if (!party.isActive()) {
      partyErrorTimer = window.setTimeout(() => {
        partyErrorTimer = null;
        if (!party.isActive()) {
          renderPartyUI({ active: false, status: 'idle' });
        }
      }, 6500);
    }
  },
});

function enterPartyMode(slugOverride) {
  const st = slugOverride ? state.stationsBySlug.get(slugOverride) : getCurrentStation();
  if (!st) return false;
  audio.setMount(st.mount);
  // Synchronous call directly inside user click/tap gesture for iOS AudioContext unlock
  return party.enter(st.slug);
}

function exitPartyMode({ resumeNormal = true } = {}) {
  const withWebAudio = getSettings().visualizer;
  const detachForTouch = touchDevice && !withWebAudio;
  visualizer.setPartyClock(null);
  party.leave({
    resumeNormal,
    withWebAudio,
    detachForTouch,
  });
}

function handlePlayPauseToggle() {
  if (party.isActive()) {
    exitPartyMode({ resumeNormal: false });
    return;
  }
  audio.togglePlay({ withWebAudio: getSettings().visualizer });
}

if (partyToggleBtn) {
  partyToggleBtn.addEventListener('click', () => {
    if (!state.loaded) return;
    if (!splashDismissed) {
      splashDismissed = true;
      pendingPartyAutoJoin = false;
      visualizer.setActive(true);
      zen.wake();
      if (splashScreen) {
        splashScreen.classList.add('dismissed');
        window.setTimeout(() => {
          splashScreen.hidden = true;
        }, 300);
      }
    }
    if (party.isActive()) {
      exitPartyMode({ resumeNormal: true });
    } else {
      enterPartyMode();
    }
  });
}

function holdPartyHudInteraction() {
  partyHudHoldUntil = performance.now() + 4000;
  if (typeof zen !== 'undefined' && zen) {
    zen.wake();
  }
}

if (partyHud) {
  partyHud.addEventListener('pointerenter', () => {
    partyHudHover = true;
  });
  partyHud.addEventListener('pointerleave', () => {
    partyHudHover = false;
  });
  partyHud.addEventListener('pointerdown', holdPartyHudInteraction, { passive: true });
}

if (partyExitBtn) {
  partyExitBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    holdPartyHudInteraction();
    exitPartyMode({ resumeNormal: true });
  });
}

if (partyResumeBtn) {
  partyResumeBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    holdPartyHudInteraction();
    // Synchronous call inside user tap for iOS Safari / Android Chrome AudioContext unlock
    party.resumeAudioSync();
  });
}

function handlePartyReconnectClick(ev) {
  ev.stopPropagation();
  holdPartyHudInteraction();
  // Synchronous AudioContext recreate inside user tap (fixes Android Bluetooth A2DP routing quirk)
  party.reconnectAudioSync();
}

if (partyReconnectBtn) {
  partyReconnectBtn.addEventListener('click', handlePartyReconnectClick);
}
if (partyAudioResetBtn) {
  partyAudioResetBtn.addEventListener('click', handlePartyReconnectClick);
}

for (const btn of partyNudgeBtns) {
  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    holdPartyHudInteraction();
    const delta = Number(btn.dataset.nudge) || 0;
    party.nudgeUserCalibMs(delta);
  });
}

function bindPresetBtn(btn) {
  if (!btn) return;
  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    holdPartyHudInteraction();
    const val = Number(btn.dataset.preset) || 0;
    party.setUserCalibMs(val);
  });
}
bindPresetBtn(partyPresetSpeakerBtn);
bindPresetBtn(partyPresetBtBtn);

async function copyTextWithFallback(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) {
    // Fall back to execCommand below when Clipboard API is unavailable or denied
  }
  try {
    const ta = document.createElement('textarea');
    ta.className = 'sr-only-copy';
    ta.setAttribute('readonly', '');
    ta.value = text;
    document.body.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = Boolean(document.execCommand('copy'));
    ta.remove();
    return ok;
  } catch (_) {
    return false;
  }
}

if (partyShareBtn) {
  partyShareBtn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    holdPartyHudInteraction();
    const st = getCurrentStation();
    const slug = party.getStation() || (st ? st.slug : state.currentSlug) || 'riot';
    const shareUrl = `${window.location.origin}/?party=${encodeURIComponent(slug)}`;
    const copied = await copyTextWithFallback(shareUrl);
    if (copied) {
      partyShareBtn.textContent = '[ COPIED ]';
      partyShareBtn.classList.add('flash-ok');
      if (partyShareTimer !== null) window.clearTimeout(partyShareTimer);
      partyShareTimer = window.setTimeout(() => {
        partyShareTimer = null;
        partyShareBtn.textContent = '[ COPY PARTY LINK ]';
        partyShareBtn.classList.remove('flash-ok');
      }, 1500);
    }
  });
}

const panels = initPanels({});
const reportModal = initReportModal();
const trackbar = initTrackbar({
  audio,
  onOpenReport: () => reportModal.open(),
  onHeartAdded: (heart) => panels.prependHeartDOM(heart),
  getUsername: () => panels.getUsernameInput(),
  getPlayoutWallMs: () => (party.isActive() ? party.getPlayoutWallMs() : null),
  onTogglePlay: handlePlayPauseToggle,
});

const aboutModal = initAboutModal({
  onSelectStation: (slug) => selectStation(slug, { userInitiated: true }),
  onVisualizerToggle: (enabled) => {
    visualizer.setEnabled(enabled);
    if (party.isActive()) {
      // Keep Party Mode AudioContext alive; only toggle Butterchurn rendering loop
      return;
    }
    if (enabled) {
      // Called synchronously inside user click/change gesture
      audio.attachWebAudioSync();
    } else {
      // Detaches Web Audio & replaces <audio> element for iOS lock-screen playback
      audio.detachWebAudio();
    }
  },
});

devMenu = initDevMenu({
  onThemeChanged: () => {
    visualizer.refreshTheme();
    renderDropdown();
    aboutModal.refreshStations();
  },
  onNextPreset: () => {
    visualizer.nextPreset();
  },
});
devMenu.updateRendererStatus(visualizer.getRendererState());
devMenu.updatePartyTelemetry(party.getStateSnapshot(), party.getTelemetry());

const zen = createZenController({
  isBlocked: () =>
    !splashDismissed ||
    aboutModal.isOpen() ||
    reportModal.isOpen() ||
    devMenu.isOpen() ||
    panels.isCoverLightboxOpen() ||
    partyHudHover ||
    performance.now() < partyHudHoldUntil ||
    document.body.classList.contains('party-needs-recovery') ||
    Boolean(partyHud && !partyHud.hidden && partyHud.contains(document.activeElement)) ||
    Boolean(channelSelector && channelSelector.classList.contains('open')),
});

const initialSettings = getSettings();
panels.applyPanelVisibility(initialSettings);
visualizer.applySettings(initialSettings);
zen.applySettings(initialSettings);

subscribeSettings((next) => {
  panels.applyPanelVisibility(next);
  visualizer.applySettings(next);
  zen.applySettings(next);
  trackbar.updateProgress();
});

function syncStationHintLayout() {
  const visible = Boolean(tutorialTooltip && !tutorialTooltip.hidden);
  document.body.classList.toggle('has-station-hint', visible);
}

if (tutorialTooltip && isHintDismissed()) {
  tutorialTooltip.hidden = true;
}
syncStationHintLayout();

function renderSiteBranding() {
  if (splashTitle) splashTitle.textContent = state.siteName;
  if (aboutSiteTitle) aboutSiteTitle.textContent = state.siteName;
  if (aboutFooterStatus) {
    aboutFooterStatus.textContent = state.mockMode
      ? `// ${state.siteName} — MOCK_MODE local preview`
      : `// ${state.siteName} — self-hosted broadcast node`;
  }
  updateDocumentTitle();
}

function updateDocumentTitle() {
  const st = getCurrentStation();
  const track = st ? formatTrackShort(st.now_playing) : '';
  if (track && st) {
    document.title = `${state.siteName} | ${st.name} — ${track}`;
  } else if (st) {
    document.title = `${state.siteName} | ${st.name}`;
  } else {
    document.title = state.siteName;
  }
}

function renderStreamStatus(status) {
  if (liveDot) {
    liveDot.classList.toggle('paused', status === 'paused' || status === 'idle');
    liveDot.classList.toggle('reconnecting', status === 'reconnecting' || status === 'connecting');
  }
  if (streamStatusBadge) {
    if (status === 'connecting') {
      streamStatusBadge.textContent = 'BUFFERING';
      streamStatusBadge.hidden = false;
    } else if (status === 'reconnecting') {
      streamStatusBadge.textContent = 'RECONNECTING';
      streamStatusBadge.hidden = false;
    } else if (status === 'paused') {
      streamStatusBadge.textContent = 'PAUSED';
      streamStatusBadge.hidden = false;
    } else {
      streamStatusBadge.hidden = true;
    }
  }
  if (pauseMessage && splashDismissed) {
    if (status === 'paused') {
      pauseMessage.textContent = '[ PAUSED — CLICK ANYWHERE OR PRESS SPACE ]';
      pauseMessage.hidden = false;
    } else if (status === 'reconnecting') {
      pauseMessage.textContent = '[ SIGNAL LOST — RECONNECTING... ]';
      pauseMessage.hidden = false;
    } else {
      pauseMessage.hidden = true;
    }
  }
}

function renderListeners() {
  const st = getCurrentStation();
  if (listenersCount) listenersCount.textContent = String(state.totalListeners);
  if (listenersLocalCount) listenersLocalCount.textContent = String(st ? st.listeners || 0 : 0);
  if (listenersLocalName) listenersLocalName.textContent = st ? st.name : '---';
}

function renderDropdown() {
  if (!channelDropdown) return;
  const frag = document.createDocumentFragment();

  for (const st of state.stations) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'channel-option';
    btn.setAttribute('role', 'option');
    const isCurrent = st.slug === state.currentSlug;
    btn.setAttribute('aria-selected', String(isCurrent));
    if (isCurrent) btn.classList.add('active');

    // Strictly CSSOM custom properties — zero inline style="..." attributes
    const theme = getEffectiveStationTheme(st);
    if (theme) {
      if (theme.menuBg) btn.style.setProperty('--opt-bg', theme.menuBg);
      if (theme.menuText) btn.style.setProperty('--opt-text', theme.menuText);
    }

    const mainSpan = document.createElement('span');
    mainSpan.className = 'channel-option-main';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'channel-option-name';
    nameSpan.textContent = st.name;

    mainSpan.appendChild(nameSpan);

    if (st.description) {
      const descSpan = document.createElement('span');
      descSpan.className = 'channel-option-desc';
      descSpan.textContent = st.description;
      mainSpan.appendChild(descSpan);
    }

    const metaSpan = document.createElement('span');
    metaSpan.className = 'channel-option-meta';
    metaSpan.textContent = `${st.listeners || 0}`;

    btn.append(mainSpan, metaSpan);
    btn.addEventListener('click', () => {
      toggleDropdown(false);
      selectStation(st.slug, { userInitiated: true });
    });

    frag.appendChild(btn);
  }

  channelDropdown.replaceChildren(frag);
}

let hoverCloseTimer = null;
const supportsHoverPointer =
  typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover) and (pointer: fine)').matches;

function clearHoverCloseTimer() {
  if (hoverCloseTimer !== null) {
    window.clearTimeout(hoverCloseTimer);
    hoverCloseTimer = null;
  }
}

function toggleDropdown(force) {
  if (!channelSelector || !currentChannelBtn) return;
  clearHoverCloseTimer();
  const open = typeof force === 'boolean' ? force : !channelSelector.classList.contains('open');
  channelSelector.classList.toggle('open', open);
  currentChannelBtn.setAttribute('aria-expanded', String(open));
}

if (currentChannelBtn) {
  currentChannelBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toggleDropdown();
  });
}

if (supportsHoverPointer && currentChannelBtn && channelDropdown) {
  const openOnHover = () => {
    clearHoverCloseTimer();
    toggleDropdown(true);
  };
  const scheduleHoverClose = () => {
    clearHoverCloseTimer();
    hoverCloseTimer = window.setTimeout(() => {
      hoverCloseTimer = null;
      toggleDropdown(false);
    }, 140);
  };
  currentChannelBtn.addEventListener('mouseenter', openOnHover);
  channelDropdown.addEventListener('mouseenter', openOnHover);
  currentChannelBtn.addEventListener('mouseleave', scheduleHoverClose);
  channelDropdown.addEventListener('mouseleave', scheduleHoverClose);
}

function isBackgroundToggleTarget(target) {
  if (!(target instanceof Element)) return false;
  if (
    target.closest('#channel-selector') ||
    target.closest('#top-actions') ||
    target.closest('.panel') ||
    target.closest('#bottom-status-bar') ||
    target.closest('#party-hud') ||
    target.closest('#party-error-bar') ||
    target.closest('#cover-container') ||
    target.closest('#cover-lightbox') ||
    target.closest('#trackbar') ||
    target.closest('#about-page') ||
    target.closest('#report-modal') ||
    target.closest('#dev-menu') ||
    target.closest('#splash-screen') ||
    target.closest('button, a, input, textarea, select, label')
  ) {
    return false;
  }
  return true;
}

document.addEventListener('click', (ev) => {
  if (ev.defaultPrevented) return;
  const dropdownWasOpen = Boolean(channelSelector && channelSelector.classList.contains('open'));
  if (dropdownWasOpen && !channelSelector.contains(ev.target)) {
    toggleDropdown(false);
    return;
  }

  if (
    !splashDismissed ||
    aboutModal.isOpen() ||
    reportModal.isOpen() ||
    devMenu.isOpen() ||
    panels.isCoverLightboxOpen()
  ) {
    return;
  }

  const sel = window.getSelection ? window.getSelection().toString() : '';
  if (sel && sel.length > 0) return;

  if (isBackgroundToggleTarget(ev.target)) {
    handlePlayPauseToggle();
  }
});

window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    toggleDropdown(false);
  }
});

function renderCurrentStationUI({ announce = false, forceAnnounce = false } = {}) {
  const st = getCurrentStation();
  if (!st) return;

  const profile = getStationVisualProfile(st.slug);
  applyStationTheme(st);
  audio.setAnalysisEQ(profile.analysisEQ);
  audio.setAnalysisGain(profile.analysisGain);
  visualizer.setStation(st.slug, { blend: forceAnnounce });
  visualizer.refreshTheme();
  devMenu.refreshStation();

  if (currentChannelName) currentChannelName.textContent = st.name;
  renderDropdown();
  renderListeners();
  panels.renderHistory();
  panels.renderCover();
  trackbar.renderTrack();
  updateDocumentTitle();
  audio.updateMediaSessionMetadata(st, st.now_playing, state.siteName);
  aboutModal.refreshStations();

  if (announce && splashDismissed) {
    visualizer.announceTrack(st, st.now_playing, { force: forceAnnounce });
  }
}

function selectStation(slug, { userInitiated = false } = {}) {
  if (!state.stationsBySlug.has(slug)) return;
  const changed = state.currentSlug !== slug;
  state.currentSlug = slug;
  saveStationSlug(slug);

  if (userInitiated && tutorialTooltip && !tutorialTooltip.hidden) {
    tutorialTooltip.hidden = true;
    dismissHint();
    syncStationHintLayout();
  }

  renderCurrentStationUI({ announce: changed, forceAnnounce: changed });

  const st = getCurrentStation();
  if (st && splashDismissed) {
    if (party.isActive()) {
      audio.setMount(st.mount);
      party.switchStation(st.slug);
    } else {
      const withWebAudio = getSettings().visualizer;
      if (changed || !audio.isPlaying()) {
        audio.play(st.mount, { withWebAudio });
      }
    }
  }
}

function unlockFromSplash() {
  if (splashDismissed || !state.loaded) return;
  splashDismissed = true;
  visualizer.setActive(true);

  const st = getCurrentStation();
  if (st) {
    if (pendingPartyAutoJoin) {
      pendingPartyAutoJoin = false;
      enterPartyMode(st.slug);
    } else {
      const withWebAudio = getSettings().visualizer;
      // Synchronous call inside click/tap handler unlocks audio + lazy Web Audio on iOS Safari
      audio.play(st.mount, { withWebAudio });
    }
    visualizer.announceTrack(st, st.now_playing, { force: true });
  }

  zen.wake();

  if (splashScreen) {
    splashScreen.classList.add('dismissed');
    window.setTimeout(() => {
      splashScreen.hidden = true;
    }, 300);
  }
}

if (splashScreen) {
  splashScreen.addEventListener('click', (ev) => {
    ev.stopPropagation();
    unlockFromSplash();
  });
  splashScreen.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      unlockFromSplash();
    }
  });
}

async function syncFullState({ isInitial = false } = {}) {
  try {
    const data = await fetchState();
    hydrateState(data);
    if (isInitial && pendingPartyAutoJoin && requestedPartySlug && state.stationsBySlug.has(requestedPartySlug)) {
      state.currentSlug = requestedPartySlug;
      saveStationSlug(requestedPartySlug);
    }
    renderSiteBranding();
    renderCurrentStationUI({ announce: !isInitial });
    panels.renderChat();
    panels.renderHearts();

    if (isInitial && splashScreen && splashText) {
      splashScreen.classList.add('ready');
      const activeSt = getCurrentStation();
      if (pendingPartyAutoJoin && activeSt) {
        splashScreen.classList.add('party-splash');
        splashText.textContent = `tap anywhere to join party — ${activeSt.slug}`;
      } else {
        splashScreen.classList.remove('party-splash');
        splashText.textContent = 'click anywhere to tune in.';
      }
    }
  } catch (_) {
    if (isInitial && splashText) {
      splashText.textContent = 'signal unavailable — retrying...';
      window.setTimeout(() => syncFullState({ isInitial: true }), 2500);
    }
  }
}

// Read-only / testing hook for Party Mode diagnostics & Gate 2 verification
window.__RADIO_PARTY__ = {
  getState: () => party.getStateSnapshot(),
  getTelemetry: () => party.getTelemetry(),
  getServerWallMs: () => party.getServerWallMs(),
  getPlayoutWallMs: () => party.getPlayoutWallMs(),
  getVisualizerState: () => visualizer.getRendererState(),
  getAudioStatus: () => ({
    status: audio.getStatus(),
    isPlaying: audio.isPlaying(),
    isPartyMode: audio.isPartyMode(),
    sampleRate: audio.getAudioContext() ? audio.getAudioContext().sampleRate : 0,
    contextState: audio.getAudioContext() ? audio.getAudioContext().state : 'none',
  }),
  setUserCalibMs: (ms) => party.setUserCalibMs(ms),
  nudgeUserCalibMs: (delta) => party.nudgeUserCalibMs(delta),
  resumeAudioSync: () => party.resumeAudioSync(),
  reconnectAudioSync: () => party.reconnectAudioSync(),
  enter: (slug) => enterPartyMode(slug),
  leave: (opts) => exitPartyMode(opts),
  switchStation: (slug) => selectStation(slug, { userInitiated: true }),
};

async function bootstrap() {
  await syncFullState({ isInitial: true });

  createSSEClient({
    onResync: () => {
      syncFullState({ isInitial: false });
    },
    onListeners: (snap) => {
      applyListenersUpdate(snap);
      renderListeners();
      renderDropdown();
      aboutModal.refreshStations();
    },
    onTrack: (evt) => {
      const updated = applyTrackUpdate(evt);
      if (updated && updated.slug === state.currentSlug) {
        panels.renderHistory();
        panels.renderCover();
        trackbar.renderTrack();
        updateDocumentTitle();
        audio.updateMediaSessionMetadata(updated, updated.now_playing, state.siteName);
        visualizer.onTrackChange();
        visualizer.announceTrack(updated, updated.now_playing);
      }
      aboutModal.refreshStations();
    },
    onChat: (msg) => {
      if (appendChatMessage(msg)) {
        panels.appendChatDOM(msg);
      }
    },
    onChatDelete: (id) => {
      if (removeChatMessage(id)) {
        panels.removeChatDOM(id);
      }
    },
    onChatClear: () => {
      clearChatMessages();
      panels.renderChat();
    },
    onHeart: (heart) => {
      if (prependHeartItem(heart)) {
        panels.prependHeartDOM(heart);
      }
    },
    onHeartsClear: () => {
      clearHearts();
      panels.renderHearts();
    },
  });
}

bootstrap();
