/* main.js — application entrypoint wiring state, SSE, audio, Butterchurn WASM + ASCII visualizer, Zen Mode, Dev Menu, and UI */

import { getSettings, subscribeSettings } from './settings.js';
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

const panels = initPanels({});
const reportModal = initReportModal();
const trackbar = initTrackbar({
  audio,
  onOpenReport: () => reportModal.open(),
  onHeartAdded: (heart) => panels.prependHeartDOM(heart),
  getUsername: () => panels.getUsernameInput(),
});

const aboutModal = initAboutModal({
  onSelectStation: (slug) => selectStation(slug, { userInitiated: true }),
  onVisualizerToggle: (enabled) => {
    visualizer.setEnabled(enabled);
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

const zen = createZenController({
  isBlocked: () =>
    !splashDismissed ||
    aboutModal.isOpen() ||
    reportModal.isOpen() ||
    devMenu.isOpen() ||
    panels.isCoverLightboxOpen() ||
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
    audio.togglePlay({ withWebAudio: getSettings().visualizer });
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
    const withWebAudio = getSettings().visualizer;
    if (changed || !audio.isPlaying()) {
      audio.play(st.mount, { withWebAudio });
    }
  }
}

function unlockFromSplash() {
  if (splashDismissed || !state.loaded) return;
  splashDismissed = true;
  visualizer.setActive(true);

  const st = getCurrentStation();
  if (st) {
    const withWebAudio = getSettings().visualizer;
    // Synchronous call inside click/tap handler unlocks audio + lazy Web Audio on iOS Safari
    audio.play(st.mount, { withWebAudio });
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
    renderSiteBranding();
    renderCurrentStationUI({ announce: !isInitial });
    panels.renderChat();
    panels.renderHearts();

    if (isInitial && splashScreen && splashText) {
      splashScreen.classList.add('ready');
      splashText.textContent = 'click anywhere to tune in.';
    }
  } catch (_) {
    if (isInitial && splashText) {
      splashText.textContent = 'signal unavailable — retrying...';
      window.setTimeout(() => syncFullState({ isInitial: true }), 2500);
    }
  }
}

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
