/* main.js — application entrypoint wiring state, SSE, audio, Party [SYNC]/[BEEP], Sleep Timer,
 * Keyboard Shortcuts, PWA SW/Install, Butterchurn WASM + GPU ASCII visualizer, Zen Mode, Dev Menu & UI */

import { getSettings, subscribeSettings, isTouchDevice, isIOSSafari } from './settings.js';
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
const currentChannelBadge = document.getElementById('current-channel-badge');
const channelDropdown = document.getElementById('channel-dropdown');
const tutorialTooltip = document.getElementById('tutorial-tooltip');
const partyToggleBtn = document.getElementById('party-toggle');

// Discreet PWA install announcement banner
const installBanner = document.getElementById('install-banner');
const installBannerText = document.getElementById('install-banner-text');
const installBannerBtn = document.getElementById('install-banner-btn');
const installBannerClose = document.getElementById('install-banner-close');
const INSTALL_BANNER_DISMISSED_KEY = 'radio_install_banner_dismissed_v1';

// Hidden-by-default Party [ SYNC ] menu elements
const partySyncToggleBtn = document.getElementById('party-sync-toggle');
const partySyncPanel = document.getElementById('party-sync-panel');
const partySyncHideBtn = document.getElementById('party-sync-hide');
const partyCalibReadout = document.getElementById('party-calib-readout');
const partyCalibSlider = document.getElementById('party-calib-slider');
const partyBeepToggleBtn = document.getElementById('party-beep-toggle');
const partyBeepDot = document.getElementById('party-beep-dot');
const partyBeepLabel = document.getElementById('party-beep-label');
const partyCopyLinkBtn = document.getElementById('party-copy-link');

const sleepTimerBadge = document.getElementById('sleep-timer-badge');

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
let partySyncOpen = false;
let beepPulseTimer = null;
let partyCopyTimer = null;
let sleepNoticeTimer = null;
let deferredInstallPrompt = null;

// Optional deep-links: ?party=<slug> (arms Party Mode on splash unlock) or ?station=<slug>
const urlParams = new URLSearchParams(window.location.search);
let pendingPartyAutoJoin = urlParams.has('party');
const requestedPartySlug = (urlParams.get('party') || '').trim().toLowerCase();
const requestedStationSlug = (urlParams.get('station') || '').trim().toLowerCase();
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
  onMediaSessionAction: (action) => {
    if (action === 'play') {
      if (party.isActive()) {
        audio.resumePartyAudioSync();
      } else {
        const st = getCurrentStation();
        if (st) audio.play(st.mount, { withWebAudio: getSettings().visualizer });
      }
    } else if (action === 'pause' || action === 'stop') {
      if (party.isActive()) {
        exitPartyMode({ resumeNormal: false });
      } else {
        audio.pause();
      }
    } else if (action === 'nexttrack' || action === 'previoustrack') {
      stepStation(action === 'nexttrack' ? 1 : -1);
    }
  },
});

function stepStation(delta) {
  if (!state.stations || state.stations.length === 0) return;
  const idx = state.stations.findIndex((s) => s.slug === state.currentSlug);
  const base = idx >= 0 ? idx : 0;
  const nextIdx = (base + delta + state.stations.length) % state.stations.length;
  selectStation(state.stations[nextIdx].slug, { userInitiated: true });
}

function formatCalibLabel(ms) {
  const n = Math.round(Number(ms) || 0);
  return `${n > 0 ? '+' : ''}${n} ms`;
}

function setPartySyncPanelOpen(open) {
  partySyncOpen = Boolean(open) && party.isActive();
  if (partySyncPanel) {
    partySyncPanel.hidden = !partySyncOpen;
  }
  if (partySyncToggleBtn) {
    partySyncToggleBtn.setAttribute('aria-expanded', String(partySyncOpen));
    partySyncToggleBtn.classList.toggle('sync-open', partySyncOpen);
  }
}

function triggerBeepDotPulse() {
  if (!partyBeepDot) return;
  partyBeepDot.classList.remove('pulse');
  // Force reflow-free toggle via rAF
  window.requestAnimationFrame(() => {
    if (!partyBeepDot) return;
    partyBeepDot.classList.add('pulse');
    if (beepPulseTimer !== null) window.clearTimeout(beepPulseTimer);
    beepPulseTimer = window.setTimeout(() => {
      beepPulseTimer = null;
      if (partyBeepDot) partyBeepDot.classList.remove('pulse');
    }, 180);
  });
}

function renderPartySyncControls(snap) {
  const isOn = Boolean(snap && snap.active);
  if (partySyncToggleBtn) {
    partySyncToggleBtn.hidden = !isOn;
  }
  if (!isOn && partySyncOpen) {
    setPartySyncPanelOpen(false);
  }

  const calibMs = snap && typeof snap.userCalibMs === 'number' ? snap.userCalibMs : party.getUserCalibMs();
  if (partyCalibReadout) {
    partyCalibReadout.textContent = formatCalibLabel(calibMs);
  }
  if (partyCalibSlider && document.activeElement !== partyCalibSlider) {
    partyCalibSlider.value = String(calibMs);
  }

  const beepOn = Boolean(snap && snap.beepEnabled);
  if (partyBeepToggleBtn) {
    partyBeepToggleBtn.setAttribute('aria-pressed', String(beepOn));
    partyBeepToggleBtn.classList.toggle('beep-active', beepOn);
  }
  if (partyBeepLabel) {
    partyBeepLabel.textContent = beepOn ? '[ BEEP: ON ]' : '[ BEEP ]';
  }
  if (partyBeepDot && !beepOn) {
    partyBeepDot.classList.remove('pulse');
  }
}

function renderPartyUI(snap, tel) {
  const isOn = Boolean(snap && snap.active);
  const isBusy = isOn && (Boolean(snap.resyncing) || snap.status !== 'playing');
  const isSynced = isOn && !isBusy;

  if (partyToggleBtn) {
    partyToggleBtn.classList.toggle('party-active', isSynced);
    partyToggleBtn.classList.toggle('party-busy', isBusy);
    partyToggleBtn.setAttribute('aria-pressed', String(isOn));
    partyToggleBtn.setAttribute('aria-busy', String(isBusy));
    if (!isOn) {
      partyToggleBtn.textContent = '[ PARTY ]';
    } else if (isBusy) {
      partyToggleBtn.textContent = '[ PARTY... ]';
    } else {
      partyToggleBtn.textContent = '[ PARTY: ON ]';
    }
  }

  renderPartySyncControls(snap);

  const t = tel || (snap && snap.telemetry) || party.getTelemetry();
  if (devMenu) {
    devMenu.updatePartyTelemetry(snap || party.getStateSnapshot(), t);
  }
}

const party = createPartyController({
  audio,
  getNormalAudioOptions: () => {
    const withWebAudio = getSettings().visualizer;
    return {
      withWebAudio,
      detachForTouch: touchDevice && !withWebAudio,
    };
  },
  onStateChange: (snap) => {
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
  onBeepPulse: () => {
    triggerBeepDotPulse();
  },
});

function enterPartyMode(slugOverride) {
  const st = slugOverride ? state.stationsBySlug.get(slugOverride) : getCurrentStation();
  if (!st) return false;
  // Sync menu stays hidden by default whenever Party Mode activates
  setPartySyncPanelOpen(false);
  audio.setMount(st.mount);
  // Synchronous call directly inside user click/tap gesture for iOS AudioContext unlock
  return party.enter(st.slug);
}

function exitPartyMode({ resumeNormal = true } = {}) {
  setPartySyncPanelOpen(false);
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
      panels.scrollChatToBottom();
      panels.scrollHistoryToTop();
      updateInstallBannerVisibility();
    }
    if (party.isActive()) {
      exitPartyMode({ resumeNormal: true });
    } else {
      enterPartyMode();
    }
  });
}

// Wire [ SYNC ] popover controls
if (partySyncToggleBtn) {
  partySyncToggleBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    setPartySyncPanelOpen(!partySyncOpen);
  });
}
if (partySyncHideBtn) {
  partySyncHideBtn.addEventListener('click', () => setPartySyncPanelOpen(false));
}
if (partyCalibSlider) {
  partyCalibSlider.addEventListener('input', () => {
    party.setUserCalibMs(Number(partyCalibSlider.value));
  });
}
if (partySyncPanel) {
  partySyncPanel.querySelectorAll('[data-calib-nudge]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const delta = Number(btn.getAttribute('data-calib-nudge')) || 0;
      party.setUserCalibMs(party.getUserCalibMs() + delta);
    });
  });
  partySyncPanel.querySelectorAll('[data-calib-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = Number(btn.getAttribute('data-calib-preset')) || 0;
      party.setUserCalibMs(val);
    });
  });
}
if (partyBeepToggleBtn) {
  partyBeepToggleBtn.addEventListener('click', () => {
    party.toggleBeep();
  });
}
if (partyCopyLinkBtn) {
  partyCopyLinkBtn.addEventListener('click', async () => {
    const slug = party.getStation() || state.currentSlug || 'groove';
    const url = `${window.location.origin}/?party=${encodeURIComponent(slug)}`;
    let copied = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
        copied = true;
      }
    } catch (_) {
      // Fallback below
    }
    if (!copied) {
      try {
        const ta = document.createElement('textarea');
        ta.value = url;
        document.body.appendChild(ta);
        ta.select();
        copied = Boolean(document.execCommand('copy'));
        ta.remove();
      } catch (_) {
        // Ignore
      }
    }
    if (copied) {
      partyCopyLinkBtn.textContent = '[ COPIED ]';
      if (partyCopyTimer !== null) window.clearTimeout(partyCopyTimer);
      partyCopyTimer = window.setTimeout(() => {
        partyCopyTimer = null;
        partyCopyLinkBtn.textContent = '[ COPY PARTY LINK ]';
      }, 1400);
    }
  });
}

// --- Sleep Timer (OFF / 15m / 30m / 60m) ---

let sleepTimerMinutes = 0;
let sleepEndsAtMs = 0;
let sleepTickInterval = null;

function formatMMSS(sec) {
  const s = Math.max(0, Math.ceil(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function clearSleepTimer() {
  sleepTimerMinutes = 0;
  sleepEndsAtMs = 0;
  if (sleepTickInterval !== null) {
    window.clearInterval(sleepTickInterval);
    sleepTickInterval = null;
  }
  if (sleepTimerBadge) sleepTimerBadge.hidden = true;
  aboutModal.updateSleepTimerUI({ minutes: 0, remainingLabel: '' });
}

function showTemporaryPauseNotice(text, ms = 4500) {
  if (!pauseMessage) return;
  pauseMessage.textContent = text;
  pauseMessage.hidden = false;
  if (sleepNoticeTimer !== null) window.clearTimeout(sleepNoticeTimer);
  sleepNoticeTimer = window.setTimeout(() => {
    sleepNoticeTimer = null;
    renderStreamStatus(audio.getStatus());
  }, ms);
}

function tickSleepTimer() {
  if (sleepEndsAtMs <= 0) {
    clearSleepTimer();
    return;
  }
  const remainingSec = (sleepEndsAtMs - Date.now()) / 1000;
  if (remainingSec <= 0) {
    clearSleepTimer();
    audio.fadeOutAndPause(2400, () => {
      if (party.isActive()) {
        exitPartyMode({ resumeNormal: false });
      }
      showTemporaryPauseNotice('[ SLEEP TIMER — PLAYBACK PAUSED ]');
    });
    return;
  }
  const label = formatMMSS(remainingSec);
  if (sleepTimerBadge) {
    sleepTimerBadge.textContent = `ZZZ ${label}`;
    sleepTimerBadge.hidden = false;
  }
  aboutModal.updateSleepTimerUI({ minutes: sleepTimerMinutes, remainingLabel: label });
}

function setSleepTimerMinutes(minutes) {
  const mins = Math.max(0, Math.round(Number(minutes) || 0));
  if (mins <= 0) {
    clearSleepTimer();
    return;
  }
  sleepTimerMinutes = mins;
  sleepEndsAtMs = Date.now() + mins * 60 * 1000;
  if (sleepTickInterval !== null) window.clearInterval(sleepTickInterval);
  sleepTickInterval = window.setInterval(tickSleepTimer, 1000);
  tickSleepTimer();
}

if (sleepTimerBadge) {
  sleepTimerBadge.addEventListener('click', (ev) => {
    ev.stopPropagation();
    aboutModal.open('tab-settings');
  });
}

// --- Panels, Trackbar, Modals, Dev Menu, Zen ---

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
      audio.attachWebAudioSync();
    } else {
      audio.detachWebAudio();
    }
  },
  onSleepTimerChange: (mins) => setSleepTimerMinutes(mins),
  onInstallApp: () => triggerAppInstall(),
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
    partySyncOpen ||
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

// --- Chrome PWA Service Worker, beforeinstallprompt & Discreet Install Announcement ---

function isStandaloneDisplayMode() {
  return (
    (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches) ||
    Boolean(window.navigator && window.navigator.standalone)
  );
}

function isInstallBannerDismissed() {
  try {
    return window.localStorage.getItem(INSTALL_BANNER_DISMISSED_KEY) === '1';
  } catch (_) {
    return false;
  }
}

function dismissInstallBanner() {
  try {
    window.localStorage.setItem(INSTALL_BANNER_DISMISSED_KEY, '1');
  } catch (_) {
    // Ignore storage privacy errors
  }
  if (installBanner) installBanner.hidden = true;
}

function updateInstallBannerVisibility() {
  if (!installBanner) return;
  if (!splashDismissed || isStandaloneDisplayMode() || isInstallBannerDismissed()) {
    installBanner.hidden = true;
    return;
  }
  if (deferredInstallPrompt) {
    if (installBannerText) installBannerText.textContent = 'INSTALL RADIO MUEGA APP';
    if (installBannerBtn) installBannerBtn.hidden = false;
    installBanner.hidden = false;
    return;
  }
  if (isIOSSafari()) {
    if (installBannerText) installBannerText.textContent = 'ADD TO HOME SCREEN: SHARE \u2192 ADD TO HOME SCREEN';
    if (installBannerBtn) installBannerBtn.hidden = true;
    installBanner.hidden = false;
    return;
  }
  installBanner.hidden = true;
}

async function triggerAppInstall() {
  if (!deferredInstallPrompt) return;
  const promptEvt = deferredInstallPrompt;
  deferredInstallPrompt = null;
  aboutModal.setInstallAvailable(false);
  if (installBanner) installBanner.hidden = true;
  try {
    await promptEvt.prompt();
    const choice = await promptEvt.userChoice;
    if (choice && choice.outcome === 'dismissed') {
      dismissInstallBanner();
    }
  } catch (_) {
    // Ignore user cancellation
  }
}

if (installBannerBtn) {
  installBannerBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    triggerAppInstall();
  });
}

if (installBannerClose) {
  installBannerClose.addEventListener('click', (ev) => {
    ev.stopPropagation();
    dismissInstallBanner();
  });
}

window.addEventListener('beforeinstallprompt', (ev) => {
  ev.preventDefault();
  if (isStandaloneDisplayMode()) return;
  deferredInstallPrompt = ev;
  aboutModal.setInstallAvailable(true);
  updateInstallBannerVisibility();
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  aboutModal.setInstallAvailable(false);
  if (installBanner) installBanner.hidden = true;
});

if (
  'serviceWorker' in navigator &&
  (window.isSecureContext || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
) {
  // Register immediately (main.js is a deferred ES module after DOM parse; awaiting window 'load'
  // can miss registration if document.readyState is already 'complete', delaying WebAPK eligibility).
  navigator.serviceWorker
    .register('/sw.js', { scope: '/', updateViaCache: 'none' })
    .catch(() => {});
}

// --- Station UI & Dropdown ---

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
  if (pauseMessage && splashDismissed && sleepNoticeTimer === null) {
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

    if (st.badge) {
      const badgeSpan = document.createElement('span');
      badgeSpan.className = 'station-badge notranslate';
      badgeSpan.setAttribute('translate', 'no');
      badgeSpan.textContent = st.badge;
      mainSpan.appendChild(badgeSpan);
    }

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
    target.closest('#party-sync-panel') ||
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
  const wokeFromZen = zen.consumeWakeClick();
  const dropdownWasOpen = Boolean(channelSelector && channelSelector.classList.contains('open'));
  if (dropdownWasOpen && !channelSelector.contains(ev.target)) {
    toggleDropdown(false);
    return;
  }

  if (partySyncOpen && partySyncPanel && !partySyncPanel.contains(ev.target) && !partySyncToggleBtn.contains(ev.target)) {
    setPartySyncPanelOpen(false);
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

  if (wokeFromZen) return;

  if (isBackgroundToggleTarget(ev.target)) {
    handlePlayPauseToggle();
  }
});

// --- Centralized Desktop Keyboard Shortcuts (strict input/modal guard) ---

function isEditableOrModalActive() {
  const el = document.activeElement;
  if (el) {
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) {
      return true;
    }
  }
  if (
    !splashDismissed ||
    aboutModal.isOpen() ||
    reportModal.isOpen() ||
    devMenu.isOpen() ||
    panels.isCoverLightboxOpen()
  ) {
    return true;
  }
  return false;
}

window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    toggleDropdown(false);
    if (partySyncOpen) setPartySyncPanelOpen(false);
    return;
  }
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (isEditableOrModalActive()) return;

  const activeTag = document.activeElement ? document.activeElement.tagName : '';

  if (ev.code === 'Space') {
    if (ev.repeat || activeTag === 'BUTTON') return;
    ev.preventDefault();
    handlePlayPauseToggle();
    return;
  }

  const keyLower = (ev.key || '').toLowerCase();
  if (keyLower === 'm') {
    if (ev.repeat) return;
    ev.preventDefault();
    trackbar.toggleMute();
    return;
  }

  if (keyLower === 'z') {
    if (ev.repeat) return;
    ev.preventDefault();
    zen.toggleNow();
    return;
  }

  if (ev.key === 'ArrowUp') {
    ev.preventDefault();
    trackbar.adjustVolume(0.05);
    return;
  }

  if (ev.key === 'ArrowDown') {
    ev.preventDefault();
    trackbar.adjustVolume(-0.05);
    return;
  }

  if (ev.key >= '1' && ev.key <= '9') {
    if (ev.repeat) return;
    const idx = Number(ev.key) - 1;
    if (idx >= 0 && idx < state.stations.length) {
      ev.preventDefault();
      selectStation(state.stations[idx].slug, { userInitiated: true });
    }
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
  if (currentChannelBadge) {
    const badgeText = typeof st.badge === 'string' ? st.badge.trim() : '';
    currentChannelBadge.textContent = badgeText;
    currentChannelBadge.hidden = !badgeText;
  }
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
      audio.play(st.mount, { withWebAudio });
    }
    visualizer.announceTrack(st, st.now_playing, { force: true });
  }

  zen.wake();
  panels.scrollChatToBottom();
  panels.scrollHistoryToTop();
  updateInstallBannerVisibility();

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
    if (isInitial) {
      if (pendingPartyAutoJoin && requestedPartySlug && state.stationsBySlug.has(requestedPartySlug)) {
        state.currentSlug = requestedPartySlug;
        saveStationSlug(requestedPartySlug);
      } else if (requestedStationSlug && state.stationsBySlug.has(requestedStationSlug)) {
        state.currentSlug = requestedStationSlug;
        saveStationSlug(requestedStationSlug);
      }
    }
    renderSiteBranding();
    renderCurrentStationUI({ announce: !isInitial });
    panels.renderChat();
    panels.renderHearts();

    if (isInitial && splashScreen && splashText) {
      splashScreen.classList.add('ready');
      const activeSt = getCurrentStation();
      if (pendingPartyAutoJoin && activeSt) {
        splashText.textContent = `tap anywhere to join party — ${activeSt.slug}`;
      } else {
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

// Read-only / testing hook for Party Mode, Visualizer, Audio & UX diagnostics
window.__RADIO_PARTY__ = {
  getState: () => party.getStateSnapshot(),
  getTelemetry: () => party.getTelemetry(),
  getServerWallMs: () => party.getServerWallMs(),
  getPlayoutWallMs: () => party.getPlayoutWallMs(),
  getUserCalibMs: () => party.getUserCalibMs(),
  setUserCalibMs: (ms) => party.setUserCalibMs(ms),
  isBeepEnabled: () => party.isBeepEnabled(),
  toggleBeep: () => party.toggleBeep(),
  getVisualizerState: () => visualizer.getRendererState(),
  getBannerMetrics: () => visualizer.getBannerMetrics(),
  getAudioStatus: () => ({
    status: audio.getStatus(),
    isPlaying: audio.isPlaying(),
    isPartyMode: audio.isPartyMode(),
    isWebAudioBound: audio.isWebAudioBound(),
    keepalivePlaying: audio.isKeepalivePlaying(),
    routingMode: audio.getRoutingMode(),
    volume: audio.getVolume(),
    sampleRate: audio.getAudioContext() ? audio.getAudioContext().sampleRate : 0,
    contextState: audio.getAudioContext() ? audio.getAudioContext().state : 'none',
  }),
  getSleepTimerState: () => ({
    minutes: sleepTimerMinutes,
    active: sleepEndsAtMs > 0,
    remainingSec: sleepEndsAtMs > 0 ? Math.max(0, Math.ceil((sleepEndsAtMs - Date.now()) / 1000)) : 0,
  }),
  setSleepTimerMinutes,
  getChatUnreadCount: () => panels.getChatUnreadCount(),
  isZenActive: () => zen.isActive(),
  isZenDrift: () => zen.isDrift(),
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
