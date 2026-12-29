/* about.js — fullscreen #about-page modal, STATIONS directory, SETTINGS persistence, LOGS */

import { getSettings, updateSettings, resetSettings, subscribeSettings } from './settings.js';
import { state, formatTrackShort, getEffectiveStationTheme } from './state.js';

export function initAboutModal({ onSelectStation, onVisualizerToggle, onSleepTimerChange, onInstallApp }) {
  const modal = document.getElementById('about-page');
  const closeBtn = document.getElementById('about-close');
  const backBtn = document.getElementById('about-back');
  const stationsToggleBtn = document.getElementById('stations-toggle');
  const settingsToggleBtn = document.getElementById('settings-toggle');
  const aboutToggleBtn = document.getElementById('about-toggle');

  const tabs = Array.from(document.querySelectorAll('.about-tab'));
  const panes = Array.from(document.querySelectorAll('.about-pane'));
  const indexCards = Array.from(document.querySelectorAll('.index-card'));

  const stationProfilesEl = document.getElementById('station-profiles');
  const stationExportsEl = document.getElementById('station-exports');
  const changelogEl = document.getElementById('changelog');

  // Settings form elements
  const setVisualizer = document.getElementById('set-visualizer');
  const setVisualMode = document.getElementById('set-visual-mode');
  const setFlowSpeed = document.getElementById('set-flow-speed');
  const setFlowSpeedVal = document.getElementById('set-flow-speed-val');
  const setEdges = document.getElementById('set-edges');
  const setTitleCard = document.getElementById('set-title-card');
  const setCharset = document.getElementById('set-charset');
  const setPanelHistory = document.getElementById('set-panel-history');
  const setPanelChat = document.getElementById('set-panel-chat');
  const setPanelHearts = document.getElementById('set-panel-hearts');
  const setPanelCover = document.getElementById('set-panel-cover');
  const setZenMode = document.getElementById('set-zen-mode');
  const setZenDelay = document.getElementById('set-zen-delay');
  const setSleepTimer = document.getElementById('set-sleep-timer');
  const setSleepStatus = document.getElementById('set-sleep-status');
  const setMetaDelay = document.getElementById('set-meta-delay');
  const setInstallAppGroup = document.getElementById('set-install-app-group');
  const setInstallAppBtn = document.getElementById('set-install-app-btn');
  const setResetBtn = document.getElementById('set-reset-btn');

  let logsLoaded = false;

  function activateTab(targetId) {
    tabs.forEach((tab) => {
      const isActive = tab.dataset.target === targetId;
      tab.classList.toggle('active', isActive);
      tab.setAttribute('aria-selected', String(isActive));
    });

    panes.forEach((pane) => {
      const isActive = pane.id === targetId;
      pane.classList.toggle('active', isActive);
      pane.hidden = !isActive;
    });

    modal.classList.toggle('mobile-pane-open', targetId !== 'tab-index');

    if (targetId === 'tab-stations') {
      renderStationsTab();
    } else if (targetId === 'tab-settings') {
      renderExports();
    } else if (targetId === 'tab-logs') {
      loadLogs();
    }
  }

  function open(targetId = 'tab-index') {
    activateTab(targetId);
    modal.hidden = false;
  }

  function close() {
    modal.hidden = true;
  }

  if (stationsToggleBtn) stationsToggleBtn.addEventListener('click', () => open('tab-stations'));
  if (settingsToggleBtn) settingsToggleBtn.addEventListener('click', () => open('tab-settings'));
  if (aboutToggleBtn) aboutToggleBtn.addEventListener('click', () => open('tab-index'));
  if (closeBtn) closeBtn.addEventListener('click', close);
  if (backBtn) backBtn.addEventListener('click', () => activateTab('tab-index'));

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      if (tab.dataset.target) activateTab(tab.dataset.target);
    });
  });

  indexCards.forEach((card) => {
    card.addEventListener('click', () => {
      if (card.dataset.target) activateTab(card.dataset.target);
    });
  });

  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !modal.hidden) {
      close();
    }
  });

  function renderStationsTab() {
    if (!stationProfilesEl) return;
    const frag = document.createDocumentFragment();

    for (const st of state.stations) {
      const card = document.createElement('article');
      card.className = 'station-card';
      const theme = getEffectiveStationTheme(st);
      if (theme) {
        if (theme.accent) card.style.setProperty('--card-accent', theme.accent);
        if (theme.menuBg) card.style.setProperty('--card-menu-bg', theme.menuBg);
        if (theme.menuText) card.style.setProperty('--card-menu-text', theme.menuText);
      }

      const top = document.createElement('div');
      top.className = 'station-card-top';

      const titleGroup = document.createElement('span');
      titleGroup.className = 'station-card-title-group';

      const nameEl = document.createElement('span');
      nameEl.className = 'station-card-name notranslate';
      nameEl.setAttribute('translate', 'no');
      nameEl.textContent = st.name;
      titleGroup.appendChild(nameEl);

      if (st.badge) {
        const badgeEl = document.createElement('span');
        badgeEl.className = 'station-badge notranslate';
        badgeEl.setAttribute('translate', 'no');
        badgeEl.textContent = st.badge;
        titleGroup.appendChild(badgeEl);
      }

      const countEl = document.createElement('span');
      countEl.className = 'station-card-listeners';
      countEl.textContent = `${st.listeners || 0} listening`;

      top.append(titleGroup, countEl);

      const descEl = document.createElement('p');
      descEl.className = 'station-card-desc';
      descEl.textContent = st.description || '';

      const nowEl = document.createElement('div');
      nowEl.className = 'station-card-now';
      const npShort = formatTrackShort(st.now_playing);
      nowEl.textContent = npShort ? `Now: ${npShort}` : 'Now: standby';

      const foot = document.createElement('div');
      foot.className = 'station-card-footer';

      const mountEl = document.createElement('span');
      mountEl.className = 'station-card-mount';
      mountEl.textContent = st.mount;

      const tuneBtn = document.createElement('button');
      tuneBtn.type = 'button';
      tuneBtn.className = 'station-tune-btn';
      const isCurrent = st.slug === state.currentSlug;
      if (isCurrent) {
        tuneBtn.classList.add('is-active');
        tuneBtn.textContent = '[ ON AIR ]';
      } else {
        tuneBtn.textContent = '[ TUNE IN ]';
      }
      tuneBtn.addEventListener('click', () => {
        if (onSelectStation) onSelectStation(st.slug);
        close();
      });

      foot.append(mountEl, tuneBtn);
      card.append(top, descEl, nowEl, foot);
      frag.appendChild(card);
    }

    stationProfilesEl.replaceChildren(frag);
  }

  function renderExports() {
    if (!stationExportsEl) return;
    const origin = window.location.origin;
    const frag = document.createDocumentFragment();

    for (const st of state.stations) {
      const row = document.createElement('div');
      row.className = 'export-row';

      const urlText = `${origin}${st.mount}`;
      const label = document.createElement('span');
      label.className = 'export-row-url';
      label.textContent = `${st.name}: ${urlText}`;

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'export-copy-btn';
      copyBtn.textContent = '[ COPY ]';
      copyBtn.addEventListener('click', async () => {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(urlText);
          }
          copyBtn.textContent = '[ COPIED ]';
          window.setTimeout(() => {
            copyBtn.textContent = '[ COPY ]';
          }, 1200);
        } catch (_) {
          // Ignore clipboard errors
        }
      });

      row.append(label, copyBtn);
      frag.appendChild(row);
    }

    stationExportsEl.replaceChildren(frag);
  }

  async function loadLogs() {
    if (logsLoaded || !changelogEl) return;
    logsLoaded = true;
    try {
      const res = await fetch('data/changelog.json', { cache: 'default' });
      if (!res.ok) throw new Error('failed');
      const items = await res.json();
      const frag = document.createDocumentFragment();

      for (const entry of items) {
        const box = document.createElement('article');
        box.className = 'changelog-entry';

        const head = document.createElement('div');
        head.className = 'changelog-head';

        const ver = document.createElement('span');
        ver.className = 'changelog-version';
        ver.textContent = `${entry.version} — ${entry.title}`;

        const dt = document.createElement('span');
        dt.className = 'changelog-date';
        dt.textContent = entry.date || '';

        head.append(ver, dt);

        const ul = document.createElement('ul');
        for (const line of entry.entries || []) {
          const li = document.createElement('li');
          li.textContent = line;
          ul.appendChild(li);
        }

        box.append(head, ul);
        frag.appendChild(box);
      }

      changelogEl.replaceChildren(frag);
    } catch (_) {
      logsLoaded = false;
      const err = document.createElement('p');
      err.className = 'muted-entry';
      err.textContent = 'Could not load changelog.';
      changelogEl.replaceChildren(err);
    }
  }

  function syncSettingsInputs(s) {
    if (setVisualizer) setVisualizer.checked = s.visualizer;
    if (setVisualMode) setVisualMode.value = s.visualMode || 'auto';
    const spd = typeof s.flowSpeed === 'number' && Number.isFinite(s.flowSpeed) ? s.flowSpeed : 1.0;
    if (setFlowSpeed) setFlowSpeed.value = String(spd);
    if (setFlowSpeedVal) setFlowSpeedVal.textContent = `${spd.toFixed(2)}x`;
    if (setEdges) setEdges.checked = s.asciiContours;
    if (setTitleCard) setTitleCard.checked = s.titleCard;
    if (setCharset && document.activeElement !== setCharset) setCharset.value = s.customCharset || '';
    if (setPanelHistory) setPanelHistory.checked = s.panelHistory;
    if (setPanelChat) setPanelChat.checked = s.panelChat;
    if (setPanelHearts) setPanelHearts.checked = s.panelHearts;
    if (setPanelCover) setPanelCover.checked = s.panelCover;
    if (setZenMode) setZenMode.checked = s.zenMode;
    if (setZenDelay) setZenDelay.value = String(s.zenDelay);
    if (setMetaDelay) setMetaDelay.value = String(s.metadataDelay);
  }

  // Bind settings controls
  if (setVisualizer) {
    setVisualizer.addEventListener('change', () => {
      const enabled = setVisualizer.checked;
      updateSettings({ visualizer: enabled });
      // Must run synchronously inside the user gesture handler for iOS Safari Web Audio!
      if (onVisualizerToggle) onVisualizerToggle(enabled);
    });
  }
  if (setVisualMode) {
    setVisualMode.addEventListener('change', () => {
      updateSettings({ visualMode: setVisualMode.value });
    });
  }
  if (setFlowSpeed) {
    const handleFlowChange = () => {
      const val = Math.round(Math.max(0.4, Math.min(1.8, Number(setFlowSpeed.value) || 1.0)) * 20) / 20;
      if (setFlowSpeedVal) setFlowSpeedVal.textContent = `${val.toFixed(2)}x`;
      updateSettings({ flowSpeed: val });
    };
    setFlowSpeed.addEventListener('input', handleFlowChange);
    setFlowSpeed.addEventListener('change', handleFlowChange);
  }
  if (setEdges) {
    setEdges.addEventListener('change', () => updateSettings({ asciiContours: setEdges.checked }));
  }
  if (setTitleCard) {
    setTitleCard.addEventListener('change', () => updateSettings({ titleCard: setTitleCard.checked }));
  }
  if (setCharset) {
    setCharset.addEventListener('input', () => {
      const val = setCharset.value.slice(0, 20);
      updateSettings({ customCharset: val });
    });
    setCharset.addEventListener('change', () => {
      const val = setCharset.value.slice(0, 20);
      updateSettings({ customCharset: val });
    });
  }
  if (setPanelHistory) {
    setPanelHistory.addEventListener('change', () => updateSettings({ panelHistory: setPanelHistory.checked }));
  }
  if (setPanelChat) {
    setPanelChat.addEventListener('change', () => updateSettings({ panelChat: setPanelChat.checked }));
  }
  if (setPanelHearts) {
    setPanelHearts.addEventListener('change', () => updateSettings({ panelHearts: setPanelHearts.checked }));
  }
  if (setPanelCover) {
    setPanelCover.addEventListener('change', () => updateSettings({ panelCover: setPanelCover.checked }));
  }
  if (setZenMode) {
    setZenMode.addEventListener('change', () => updateSettings({ zenMode: setZenMode.checked }));
  }
  if (setZenDelay) {
    setZenDelay.addEventListener('change', () => {
      const raw = setZenDelay.value.trim();
      updateSettings({ zenDelay: raw === '' ? 60 : Number(raw) });
    });
  }
  if (setSleepTimer) {
    setSleepTimer.addEventListener('change', () => {
      if (onSleepTimerChange) onSleepTimerChange(Number(setSleepTimer.value) || 0);
    });
  }
  if (setInstallAppBtn) {
    setInstallAppBtn.addEventListener('click', () => {
      if (onInstallApp) onInstallApp();
    });
  }
  if (setMetaDelay) {
    setMetaDelay.addEventListener('change', () => updateSettings({ metadataDelay: Number(setMetaDelay.value) }));
  }
  if (setResetBtn) {
    setResetBtn.addEventListener('click', () => {
      const prevVis = getSettings().visualizer;
      const next = resetSettings();
      if (prevVis !== next.visualizer && onVisualizerToggle) {
        onVisualizerToggle(next.visualizer);
      }
    });
  }

  subscribeSettings((next) => syncSettingsInputs(next));
  syncSettingsInputs(getSettings());

  return {
    open,
    close,
    isOpen: () => Boolean(modal && !modal.hidden),
    refreshStations: () => {
      if (!modal.hidden) {
        renderStationsTab();
      }
    },
    updateSleepTimerUI: ({ minutes = 0, remainingLabel = '' } = {}) => {
      if (setSleepTimer && document.activeElement !== setSleepTimer) {
        setSleepTimer.value = String(minutes);
      }
      if (setSleepStatus) {
        setSleepStatus.textContent = remainingLabel
          ? `Sleep timer active — fading out & stopping in ${remainingLabel}.`
          : 'Smoothly fades out and stops playback (including Party Mode) when the countdown ends.';
      }
    },
    setInstallAvailable: (available) => {
      if (setInstallAppGroup) {
        setInstallAppGroup.hidden = !available;
      }
    },
  };
}
