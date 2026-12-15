/* trackbar.js — footer trackbar, progress bar with delay sync, ASCII volume, <3 & copy */

import { isIOSSafari, getSettings, updateSettings } from './settings.js';
import {
  state,
  getCurrentStation,
  formatTrackDisplay,
  formatTrackShort,
  postHeart,
  prependHeartItem,
} from './state.js';

const VOL_SLOTS = 20;

export function initTrackbar({ audio, onOpenReport, onHeartAdded, getUsername, getPlayoutWallMs, onTogglePlay }) {
  const progressFill = document.getElementById('track-progress-fill');
  const playToggleBtn = document.getElementById('play-toggle-btn');
  const scroller = document.querySelector('.track-scroller');
  const trackInfo = document.getElementById('track-info');
  const volumeControl = document.getElementById('volume-control');
  const volBar = document.getElementById('vol-bar');
  const volText = document.getElementById('vol-text');
  const heartBtn = document.getElementById('chat-heart');
  const copyBtn = document.getElementById('copy-track-btn');
  const reportBtn = document.getElementById('report-track-btn');

  const ios = isIOSSafari();
  if (ios && volumeControl) {
    volumeControl.classList.add('ios-no-volume');
  }

  let currentDisplayText = '';
  let isDraggingVolume = false;

  function renderVolume(vol) {
    if (!volumeControl || ios) return;
    const clamped = Math.max(0, Math.min(1, vol));
    const pct = Math.round(clamped * 100);
    const filled = Math.round(clamped * VOL_SLOTS);
    const bar = `[${'|'.repeat(filled)}${'-'.repeat(VOL_SLOTS - filled)}]`;
    if (volBar) volBar.textContent = bar;
    if (volText) volText.textContent = `${pct}%`;
    volumeControl.setAttribute('aria-valuenow', String(pct));
  }

  function applyVolume(vol) {
    const clamped = Math.max(0, Math.min(1, Math.round(vol * 100) / 100));
    audio.setVolume(clamped);
    renderVolume(clamped);
    updateSettings({ volume: clamped });
  }

  function volumeFromPointerEvent(ev) {
    if (!volBar) return;
    const rect = volBar.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (ev.clientX - rect.left) / rect.width;
    applyVolume(Math.max(0, Math.min(1, ratio)));
  }

  if (!ios && volumeControl) {
    const initialVol = getSettings().volume;
    audio.setVolume(initialVol);
    renderVolume(initialVol);

    volumeControl.addEventListener('pointerdown', (ev) => {
      isDraggingVolume = true;
      volumeControl.setPointerCapture(ev.pointerId);
      volumeFromPointerEvent(ev);
    });

    volumeControl.addEventListener('pointermove', (ev) => {
      if (!isDraggingVolume) return;
      volumeFromPointerEvent(ev);
    });

    const stopDrag = () => {
      isDraggingVolume = false;
    };
    volumeControl.addEventListener('pointerup', stopDrag);
    volumeControl.addEventListener('pointercancel', stopDrag);

    volumeControl.addEventListener('keydown', (ev) => {
      const step = 0.05;
      if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        applyVolume(getSettings().volume + step);
      } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') {
        ev.preventDefault();
        applyVolume(getSettings().volume - step);
      }
    });

    // Mouse wheel volume adjustment on trackbar or open canvas background
    window.addEventListener(
      'wheel',
      (ev) => {
        const target = ev.target;
        if (
          target instanceof Element &&
          (target.closest('.panel-body') ||
            target.closest('#party-hud') ||
            target.closest('#about-page') ||
            target.closest('#report-modal') ||
            target.closest('#dev-menu') ||
            target.closest('#channel-dropdown'))
        ) {
          return;
        }
        const delta = ev.deltaY < 0 ? 0.05 : -0.05;
        applyVolume(getSettings().volume + delta);
      },
      { passive: true },
    );
  }

  function updateMarquee() {
    if (!trackInfo || !scroller) return;
    trackInfo.classList.remove('scrolling');
    const overflow = trackInfo.scrollWidth - scroller.clientWidth;
    if (overflow > 6) {
      const durationSec = Math.max(12, Math.min(36, Math.round(trackInfo.scrollWidth / 38)));
      trackInfo.style.setProperty('--marquee-duration', `${durationSec}s`);
      trackInfo.classList.add('scrolling');
    }
  }

  function renderTrack() {
    const st = getCurrentStation();
    const np = st ? st.now_playing : null;
    const text = formatTrackDisplay(np);
    if (text !== currentDisplayText && trackInfo) {
      currentDisplayText = text;
      trackInfo.textContent = text;
      updateMarquee();
    }
    updateProgress();
  }

  function updateProgress() {
    if (!progressFill) return;
    const st = getCurrentStation();
    const np = st ? st.now_playing : null;
    if (!np || !np.duration || np.duration <= 0 || !np.started_at_ms) {
      progressFill.style.setProperty('--progress', '0%');
      return;
    }
    const playoutWallMs = typeof getPlayoutWallMs === 'function' ? getPlayoutWallMs() : null;
    let elapsedSec;
    if (typeof playoutWallMs === 'number' && Number.isFinite(playoutWallMs)) {
      elapsedSec = (playoutWallMs - np.started_at_ms) / 1000;
    } else {
      const delaySec = getSettings().metadataDelay;
      elapsedSec = (Date.now() - np.started_at_ms) / 1000 - delaySec;
    }
    const pct = Math.max(0, Math.min(100, (elapsedSec / np.duration) * 100));
    progressFill.style.setProperty('--progress', `${pct.toFixed(2)}%`);
  }

  window.setInterval(updateProgress, 250);
  window.addEventListener('resize', updateMarquee);

  function renderPlayState(status) {
    if (!playToggleBtn) return;
    if (status === 'playing') {
      playToggleBtn.textContent = '[ || ]';
      playToggleBtn.setAttribute('aria-label', 'Pause stream');
    } else if (status === 'connecting' || status === 'reconnecting') {
      playToggleBtn.textContent = '[ .. ]';
      playToggleBtn.setAttribute('aria-label', 'Connecting to stream');
    } else {
      playToggleBtn.textContent = '[ > ]';
      playToggleBtn.setAttribute('aria-label', 'Play stream');
    }
  }

  function handleTogglePlay() {
    if (typeof onTogglePlay === 'function') {
      onTogglePlay();
      return;
    }
    const withWebAudio = getSettings().visualizer;
    audio.togglePlay({ withWebAudio });
  }

  if (playToggleBtn) {
    playToggleBtn.addEventListener('click', handleTogglePlay);
  }

  // Spacebar play/pause shortcut when not typing in inputs or modals
  window.addEventListener('keydown', (ev) => {
    if (ev.code !== 'Space' || ev.repeat) return;
    const tag = document.activeElement ? document.activeElement.tagName : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') return;
    const aboutEl = document.getElementById('about-page');
    const reportEl = document.getElementById('report-modal');
    const devEl = document.getElementById('dev-menu');
    const splashEl = document.getElementById('splash-screen');
    if (
      (aboutEl && !aboutEl.hidden) ||
      (reportEl && !reportEl.hidden) ||
      (devEl && !devEl.hidden) ||
      (splashEl && !splashEl.classList.contains('dismissed'))
    ) {
      return;
    }
    ev.preventDefault();
    handleTogglePlay();
  });

  function flashButton(btn, durationMs = 700) {
    if (!btn) return;
    btn.classList.add('flash-ok');
    window.setTimeout(() => btn.classList.remove('flash-ok'), durationMs);
  }

  if (heartBtn) {
    heartBtn.addEventListener('click', async () => {
      const st = getCurrentStation();
      if (!st) return;
      heartBtn.disabled = true;
      try {
        const username = getUsername ? getUsername() : 'anon';
        const created = await postHeart({ station: st.slug, username });
        flashButton(heartBtn, 900);
        if (prependHeartItem(created) && onHeartAdded) {
          onHeartAdded(created);
        }
      } catch (err) {
        heartBtn.title = err.message || 'Heart rate-limited';
      } finally {
        heartBtn.disabled = false;
      }
    });
  }

  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const st = getCurrentStation();
      const np = st ? st.now_playing : null;
      const text = formatTrackShort(np) || formatTrackDisplay(np);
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
        flashButton(copyBtn, 800);
      } catch (_) {
        // Clipboard denied
      }
    });
  }

  if (reportBtn) {
    reportBtn.addEventListener('click', () => {
      if (onOpenReport) onOpenReport();
    });
  }

  return {
    renderTrack,
    renderPlayState,
    renderVolume,
    updateProgress,
  };
}
