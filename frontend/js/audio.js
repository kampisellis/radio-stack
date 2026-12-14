/* audio.js — HTML5 audio playback, lazy Web Audio + iOS detach, watchdog & Media Session */

import { isIOSSafari } from './settings.js';

export function createAudioEngine({ slotEl, onStatusChange, onAnalyserChange, onAudioGraphChange }) {
  const SIGNAL_LOST_GRACE_MS = 6000;

  let audioEl = slotEl.querySelector('#radio');
  let currentMount = '';
  let currentVolume = 0.8;
  let shouldPlay = false;
  let status = 'idle'; // idle | connecting | playing | paused | reconnecting
  let reconnectTimer = null;
  let stallTimer = null;
  let signalLostTimer = null;
  let reconnectAttempt = 0;
  let streamGen = 0;
  let isSwitching = false;

  // Lazy Web Audio graph
  let audioCtx = null;
  let sourceNode = null;
  let analysisFilterNode = null;
  let analysisGainNode = null;
  let analyserNode = null;
  let webAudioBound = false;
  let currentAnalysisGain = 0.56;
  let currentAnalysisEQ = { type: 'lowshelf', frequency: 120, Q: 0.8, gain: 3.5 };

  const ios = isIOSSafari();

  function setStatus(next) {
    if (status === next) return;
    status = next;
    updatePlaybackState();
    if (onStatusChange) onStatusChange(next);
  }

  function clearSignalLostGrace() {
    if (signalLostTimer !== null) {
      window.clearTimeout(signalLostTimer);
      signalLostTimer = null;
    }
  }

  function clearTimers({ keepSignalGrace = false } = {}) {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (stallTimer !== null) {
      window.clearTimeout(stallTimer);
      stallTimer = null;
    }
    if (!keepSignalGrace) {
      clearSignalLostGrace();
    }
  }

  function armSignalLostGrace() {
    if (!shouldPlay || status === 'playing' || status === 'reconnecting' || signalLostTimer !== null) {
      return;
    }
    signalLostTimer = window.setTimeout(() => {
      signalLostTimer = null;
      if (shouldPlay && status !== 'playing') {
        setStatus('reconnecting');
      }
    }, SIGNAL_LOST_GRACE_MS);
  }

  function cacheBustedURL(mount) {
    const sep = mount.includes('?') ? '&' : '?';
    return `${mount}${sep}t=${Date.now()}`;
  }

  function scheduleReconnect({ quiet = false } = {}) {
    if (!shouldPlay || !currentMount) return;
    if (reconnectTimer !== null) return;
    if (quiet) {
      if (status !== 'reconnecting') {
        setStatus('connecting');
      }
      armSignalLostGrace();
    } else {
      clearSignalLostGrace();
      setStatus('reconnecting');
    }
    const delay = Math.min(15000, 1000 * Math.pow(2, reconnectAttempt));
    reconnectAttempt = Math.min(reconnectAttempt + 1, 5);
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      if (!shouldPlay || !currentMount) return;
      startStream(currentMount, { preserveGrace: true });
    }, delay);
  }

  function armStallWatchdog() {
    if (stallTimer !== null) window.clearTimeout(stallTimer);
    if (!shouldPlay) return;
    stallTimer = window.setTimeout(() => {
      stallTimer = null;
      if (shouldPlay && audioEl && (audioEl.paused || audioEl.readyState < 3)) {
        scheduleReconnect({ quiet: false });
      }
    }, 10000);
  }

  function clearStallWatchdog() {
    if (stallTimer !== null) {
      window.clearTimeout(stallTimer);
      stallTimer = null;
    }
  }

  function bindAudioEvents(el) {
    el.addEventListener('playing', () => {
      if (el !== audioEl) return;
      reconnectAttempt = 0;
      clearTimers();
      setStatus('playing');
    });

    el.addEventListener('timeupdate', () => {
      if (el !== audioEl) return;
      if (status === 'playing') clearStallWatchdog();
    });

    el.addEventListener('waiting', () => {
      if (el !== audioEl || !shouldPlay || isSwitching) return;
      if (status !== 'reconnecting') {
        setStatus('connecting');
        armSignalLostGrace();
      }
      armStallWatchdog();
    });

    el.addEventListener('stalled', () => {
      if (el !== audioEl || !shouldPlay || isSwitching) return;
      armSignalLostGrace();
      armStallWatchdog();
    });

    el.addEventListener('ended', () => {
      if (el !== audioEl || !shouldPlay || isSwitching) return;
      scheduleReconnect({ quiet: true });
    });

    el.addEventListener('error', () => {
      if (el !== audioEl || !shouldPlay || isSwitching) return;
      scheduleReconnect({ quiet: true });
    });

    el.addEventListener('pause', () => {
      if (el !== audioEl || isSwitching) return;
      // Handle external pause (OS lock screen / Bluetooth headset)
      if (!shouldPlay) {
        setStatus('paused');
      } else if (status === 'playing') {
        shouldPlay = false;
        clearTimers();
        setStatus('paused');
      }
    });
  }

  if (audioEl) {
    bindAudioEvents(audioEl);
  }

  function startStream(mount, { preserveGrace = false } = {}) {
    if (!audioEl || !mount) return;
    streamGen += 1;
    const gen = streamGen;
    clearTimers({ keepSignalGrace: preserveGrace });
    currentMount = mount;
    if (!preserveGrace) {
      setStatus('connecting');
    }
    armSignalLostGrace();

    isSwitching = true;
    try {
      audioEl.src = cacheBustedURL(mount);
      audioEl.load();
    } finally {
      isSwitching = false;
    }

    if (!ios) {
      audioEl.volume = currentVolume;
    }
    armStallWatchdog();
    const p = audioEl.play();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        // Ignore stale play() rejections from superseded station switches or benign load() aborts
        if (gen !== streamGen || !shouldPlay) return;
        if (err && err.name === 'AbortError') return;
        scheduleReconnect({ quiet: true });
      });
    }
  }

  /**
   * Synchronously creates & resumes AudioContext inside a user gesture.
   * Only called when visualizer is enabled.
   * Audio routing keeps speaker playback completely untouched:
   *   sourceNode ---> audioCtx.destination  (direct main playback path)
   *   sourceNode ---> analysisFilterNode ---> analysisGainNode ---> analyserNode (parallel analysis branch)
   * Butterchurn taps `analysisGainNode` so per-station EQ & headroom never alter speaker output.
   */
  function applyEQParamsToNode(node, eq) {
    if (!node || !eq) return;
    try {
      node.type = eq.type || 'peaking';
      const now = audioCtx ? audioCtx.currentTime : 0;
      const freq = Math.max(40, Math.min(16000, Number(eq.frequency) || 120));
      const q = Math.max(0.2, Math.min(6, Number(eq.Q) || 0.8));
      const gain = Math.max(-12, Math.min(12, Number(eq.gain) || 0));
      if (audioCtx) {
        node.frequency.setTargetAtTime(freq, now, 0.08);
        node.Q.setTargetAtTime(q, now, 0.08);
        node.gain.setTargetAtTime(gain, now, 0.08);
      } else {
        node.frequency.value = freq;
        node.Q.value = q;
        node.gain.value = gain;
      }
    } catch (_) {
      // Ignore unsupported filter parameter transitions
    }
  }

  function ensureAudioContextRunning() {
    if (!audioCtx) return;
    if (audioCtx.state !== 'running' && audioCtx.state !== 'closed') {
      audioCtx.resume().catch(() => {});
    }
  }

  function attachWebAudioSync() {
    if (webAudioBound || !audioEl) {
      ensureAudioContextRunning();
      return analyserNode;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;

    try {
      audioCtx = new Ctx();
      analyserNode = audioCtx.createAnalyser();
      analyserNode.fftSize = 512;
      // Lower smoothing preserves punchy kick/snare & soft lo-fi/dub transients for onset detection
      analyserNode.smoothingTimeConstant = 0.4;

      analysisFilterNode = audioCtx.createBiquadFilter();
      applyEQParamsToNode(analysisFilterNode, currentAnalysisEQ);

      analysisGainNode = audioCtx.createGain();
      analysisGainNode.gain.value = currentAnalysisGain;

      sourceNode = audioCtx.createMediaElementSource(audioEl);
      // Direct path to speakers (completely untouched by analysis EQ or gain)
      sourceNode.connect(audioCtx.destination);
      // Parallel analysis branch feeding Butterchurn + AnalyserNode only
      sourceNode.connect(analysisFilterNode);
      analysisFilterNode.connect(analysisGainNode);
      analysisGainNode.connect(analyserNode);

      webAudioBound = true;

      ensureAudioContextRunning();
      if (onAnalyserChange) onAnalyserChange(analyserNode);
      if (onAudioGraphChange) {
        onAudioGraphChange({
          context: audioCtx,
          analyser: analyserNode,
          source: sourceNode,
          analysisNode: analysisGainNode,
        });
      }
      return analyserNode;
    } catch (_) {
      webAudioBound = false;
      analysisFilterNode = null;
      analysisGainNode = null;
      analyserNode = null;
      if (onAnalyserChange) onAnalyserChange(null);
      if (onAudioGraphChange) {
        onAudioGraphChange({ context: null, analyser: null, source: null, analysisNode: null });
      }
      return null;
    }
  }

  /**
   * Smoothly adjusts sensitivity/headroom on the parallel analysis branch without affecting speaker output.
   */
  function setAnalysisGain(gain) {
    const clamped = Math.max(0.2, Math.min(2.0, Number(gain) || 0.56));
    currentAnalysisGain = clamped;
    if (analysisGainNode && audioCtx) {
      try {
        analysisGainNode.gain.setTargetAtTime(clamped, audioCtx.currentTime, 0.08);
      } catch (_) {
        analysisGainNode.gain.value = clamped;
      }
    }
  }

  /**
   * Shapes the parallel analysis branch EQ per station genre so the right instrument drives visuals.
   */
  function setAnalysisEQ(eq) {
    if (!eq || typeof eq !== 'object') return;
    currentAnalysisEQ = {
      type: eq.type || 'peaking',
      frequency: Number(eq.frequency) || 120,
      Q: Number(eq.Q) || 0.8,
      gain: Number(eq.gain) || 0,
    };
    if (analysisFilterNode) {
      applyEQParamsToNode(analysisFilterNode, currentAnalysisEQ);
    }
  }

  /**
   * Detaches Web Audio completely by closing AudioContext and replacing the
   * <audio> element with a fresh unbound element so iOS Safari can resume
   * native lock-screen / background playback cleanly.
   */
  function detachWebAudio() {
    if (!webAudioBound && !audioCtx) return;

    const wasPlaying = shouldPlay;
    const mount = currentMount;

    if (sourceNode) {
      try {
        sourceNode.disconnect();
      } catch (_) {
        // Ignore
      }
      sourceNode = null;
    }
    if (analysisFilterNode) {
      try {
        analysisFilterNode.disconnect();
      } catch (_) {
        // Ignore
      }
      analysisFilterNode = null;
    }
    if (analysisGainNode) {
      try {
        analysisGainNode.disconnect();
      } catch (_) {
        // Ignore
      }
      analysisGainNode = null;
    }
    if (analyserNode) {
      try {
        analyserNode.disconnect();
      } catch (_) {
        // Ignore
      }
      analyserNode = null;
    }
    if (audioCtx) {
      try {
        audioCtx.close().catch(() => {});
      } catch (_) {
        // Ignore
      }
      audioCtx = null;
    }
    webAudioBound = false;
    if (onAnalyserChange) onAnalyserChange(null);
    if (onAudioGraphChange) {
      onAudioGraphChange({ context: null, analyser: null, source: null, analysisNode: null });
    }

    // Replace the <audio> element to break its permanent Web Audio binding.
    if (audioEl) {
      streamGen += 1;
      isSwitching = true;
      try {
        audioEl.pause();
        audioEl.removeAttribute('src');
        audioEl.load();
      } catch (_) {
        // Ignore
      } finally {
        isSwitching = false;
      }
      const fresh = document.createElement('audio');
      fresh.id = 'radio';
      fresh.crossOrigin = 'anonymous';
      fresh.setAttribute('playsinline', '');
      fresh.preload = 'none';
      if (!ios) {
        fresh.volume = currentVolume;
      }
      audioEl.replaceWith(fresh);
      audioEl = fresh;
      bindAudioEvents(audioEl);
    }

    if (wasPlaying && mount) {
      shouldPlay = true;
      startStream(mount);
    }
  }

  function updatePlaybackState() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = status === 'playing' || status === 'connecting' ? 'playing' : 'paused';
    } catch (_) {
      // Ignore
    }
  }

  function initMediaSession() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.setActionHandler('play', () => {
        if (currentMount) {
          shouldPlay = true;
          startStream(currentMount);
        }
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        pause();
      });
      navigator.mediaSession.setActionHandler('stop', () => {
        pause();
      });
    } catch (_) {
      // Ignore unsupported actions
    }
  }

  initMediaSession();

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && shouldPlay) {
      ensureAudioContextRunning();
    }
  });

  // Safety net for mobile Safari/Chrome if AudioContext enters 'suspended' or 'interrupted'
  const resumeOnGesture = () => {
    if (shouldPlay) {
      ensureAudioContextRunning();
    }
  };
  window.addEventListener('pointerdown', resumeOnGesture, { passive: true });
  window.addEventListener('keydown', resumeOnGesture, { passive: true });

  function play(mount, { withWebAudio = false } = {}) {
    if (mount) currentMount = mount;
    if (!currentMount) return;
    shouldPlay = true;
    reconnectAttempt = 0;

    if (withWebAudio) {
      attachWebAudioSync();
    }
    startStream(currentMount);
  }

  function pause() {
    streamGen += 1;
    shouldPlay = false;
    clearTimers();
    if (audioEl) {
      isSwitching = true;
      try {
        audioEl.pause();
        // Drop live buffer so resuming catches up to live edge.
        audioEl.removeAttribute('src');
        audioEl.load();
      } finally {
        isSwitching = false;
      }
    }
    setStatus('paused');
  }

  function togglePlay({ withWebAudio = false } = {}) {
    if (shouldPlay && (status === 'playing' || status === 'connecting' || status === 'reconnecting')) {
      pause();
      return false;
    }
    play(currentMount, { withWebAudio });
    return true;
  }

  function switchStation(mount, { autoPlay = true, withWebAudio = false } = {}) {
    currentMount = mount;
    if (autoPlay && shouldPlay) {
      play(mount, { withWebAudio });
    }
  }

  function setVolume(vol) {
    currentVolume = Math.max(0, Math.min(1, Number(vol) || 0));
    if (!ios && audioEl) {
      audioEl.volume = currentVolume;
    }
  }

  function updateMediaSessionMetadata(station, nowPlaying, siteName) {
    if (!('mediaSession' in navigator) || typeof window.MediaMetadata !== 'function') return;
    const title = (nowPlaying && nowPlaying.title) || (station ? station.name : siteName);
    const artist = (nowPlaying && nowPlaying.artist) || siteName;
    const album = (nowPlaying && nowPlaying.album) || (station ? `${siteName} — ${station.name}` : siteName);
    const artwork = [];

    if (nowPlaying && nowPlaying.cover) {
      try {
        const absUrl = new URL(nowPlaying.cover, window.location.origin).href;
        artwork.push({ src: absUrl, sizes: '300x300', type: 'image/webp' });
      } catch (_) {
        // Ignore invalid URL
      }
    }

    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title,
        artist,
        album,
        artwork,
      });
    } catch (_) {
      // Ignore
    }
  }

  return {
    play,
    pause,
    togglePlay,
    switchStation,
    setVolume,
    setAnalysisGain,
    setAnalysisEQ,
    attachWebAudioSync,
    detachWebAudio,
    updateMediaSessionMetadata,
    getStatus: () => status,
    isPlaying: () => shouldPlay,
    getAnalyser: () => analyserNode,
    getAudioContext: () => audioCtx,
  };
}
