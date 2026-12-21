/* audio.js — HTML5 native audio playback, non-hijacking captureStream Web Audio analysis,
 * iOS/Android lock-screen continuity (Normal + Party keepalive), smooth click-free ramps & Media Session */

import { isIOSSafari } from './settings.js';
import { normalizeTrackParts } from './state.js';

const SILENCE_KEEPALIVE_URL = '/assets/silence.wav?v=2';

export function createAudioEngine({
  slotEl,
  onStatusChange,
  onAnalyserChange,
  onAudioGraphChange,
  onMediaSessionAction,
}) {
  const SIGNAL_LOST_GRACE_MS = 6000;

  let audioEl = slotEl.querySelector('#radio');
  const keepaliveEl = slotEl.querySelector('#party-keepalive');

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

  // Smooth volume ramp state (non-iOS)
  let rampRafId = null;
  let rampTimerId = null;

  // Lazy Web Audio graph
  let audioCtx = null;
  let sourceNode = null;
  let captureStreamSource = null;
  let captureStreamObj = null;
  let analysisFilterNode = null;
  let analysisCompressorNode = null;
  let analysisGainNode = null;
  let analyserNode = null;
  let webAudioBound = false; // true only if createMediaElementSource hijacked audioEl
  let analysisReady = false;
  let routingMode = 'unbound'; // 'unbound' | 'capture-stream' | 'native-ios-unbound' | 'media-element' | 'party-worklet'
  let currentAnalysisGain = 1.0;
  let currentAnalysisEQ = { type: 'highshelf', frequency: 2400, Q: 0.7, gain: -4 };

  // Opt-in Party Mode Web Audio nodes (AudioWorklet -> masterGain + analysisFilterNode)
  let partyMode = false;
  let partyMasterGain = null;
  let partyWorkletNode = null;
  let lastMediaMetadataInit = null;

  const ios = isIOSSafari();

  function setAudioSessionPlayback() {
    // Safari 17+: bypass hardware mute switch & keep AVAudioSession in playback category
    try {
      if (navigator.audioSession && 'type' in navigator.audioSession) {
        navigator.audioSession.type = 'playback';
      }
    } catch (_) {
      // Ignore unsupported audioSession API
    }
  }

  function supportsCaptureStream(el) {
    if (!el || ios) return false;
    // Use standard non-hijacking captureStream() only (Chromium).
    // Firefox's non-standard mozCaptureStream mutes hardware <audio> playback
    // unless routed back to audioCtx.destination; Firefox falls back cleanly to
    // createMediaElementSource -> destination + analysisFilterNode.
    return typeof el.captureStream === 'function';
  }

  function cancelVolumeRamp() {
    if (rampRafId !== null) {
      window.cancelAnimationFrame(rampRafId);
      rampRafId = null;
    }
    if (rampTimerId !== null) {
      window.clearTimeout(rampTimerId);
      rampTimerId = null;
    }
  }

  function rampElementVolume(targetVol, durationMs, onDone) {
    cancelVolumeRamp();
    if (!audioEl || ios || durationMs <= 0) {
      if (audioEl && !ios) audioEl.volume = Math.max(0, Math.min(1, targetVol));
      if (onDone) onDone();
      return;
    }
    const startVol = audioEl.volume;
    const endVol = Math.max(0, Math.min(1, targetVol));
    if (Math.abs(endVol - startVol) < 0.005) {
      audioEl.volume = endVol;
      if (onDone) onDone();
      return;
    }
    const startTs = performance.now();
    // Use setTimeout fallback if tab is hidden (rAF is paused when backgrounded)
    if (document.hidden) {
      const steps = Math.max(2, Math.min(20, Math.round(durationMs / 40)));
      let step = 0;
      const tick = () => {
        step += 1;
        const t = Math.min(1, step / steps);
        if (audioEl) audioEl.volume = startVol + (endVol - startVol) * t;
        if (t >= 1) {
          rampTimerId = null;
          if (onDone) onDone();
        } else {
          rampTimerId = window.setTimeout(tick, Math.max(16, durationMs / steps));
        }
      };
      rampTimerId = window.setTimeout(tick, Math.max(16, durationMs / steps));
      return;
    }

    const stepFrame = (now) => {
      const t = Math.min(1, (now - startTs) / durationMs);
      // Equal-power-like smooth ease
      const eased = t * t * (3 - 2 * t);
      if (audioEl) {
        audioEl.volume = Math.max(0, Math.min(1, startVol + (endVol - startVol) * eased));
      }
      if (t >= 1) {
        rampRafId = null;
        if (onDone) onDone();
      } else {
        rampRafId = window.requestAnimationFrame(stepFrame);
      }
    };
    rampRafId = window.requestAnimationFrame(stepFrame);
  }

  function applySavedMediaMetadata() {
    if (!lastMediaMetadataInit || !('mediaSession' in navigator) || typeof window.MediaMetadata !== 'function') {
      return;
    }
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata(lastMediaMetadataInit);
    } catch (_) {
      // Ignore
    }
  }

  function startPartyKeepalive() {
    if (!keepaliveEl) return;
    try {
      if (keepaliveEl.getAttribute('src') !== SILENCE_KEEPALIVE_URL) {
        keepaliveEl.src = SILENCE_KEEPALIVE_URL;
      }
      keepaliveEl.loop = true;
      keepaliveEl.muted = false;
      if (!ios) {
        keepaliveEl.volume = 1.0; // 10s ultra-quiet (~-83 dBFS) PCM WAV keeps OS MediaSession & foreground service active
      }
      const p = keepaliveEl.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          if (partyMode) {
            applySavedMediaMetadata();
            updatePlaybackState();
          }
        }).catch(() => {});
      }
    } catch (_) {
      // Ignore keepalive errors
    }
  }

  function stopPartyKeepalive() {
    if (!keepaliveEl) return;
    try {
      keepaliveEl.pause();
      keepaliveEl.removeAttribute('src');
      keepaliveEl.load();
    } catch (_) {
      // Ignore
    }
  }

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

  function disconnectCaptureStream() {
    if (captureStreamSource) {
      try {
        captureStreamSource.disconnect();
      } catch (_) {
        // Ignore
      }
      captureStreamSource = null;
    }
    captureStreamObj = null;
  }

  function tapCaptureStreamForAnalysis() {
    if (partyMode || !audioEl || !audioCtx || !analysisFilterNode || !supportsCaptureStream(audioEl)) {
      return false;
    }
    try {
      const stream = audioEl.captureStream();
      if (!stream) return false;
      const tracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : [];
      if (tracks.length === 0 && audioEl.readyState < 2) {
        return false;
      }
      if (captureStreamObj === stream && captureStreamSource) {
        return true;
      }
      disconnectCaptureStream();
      captureStreamObj = stream;
      captureStreamSource = audioCtx.createMediaStreamSource(stream);
      // Strictly parallel analysis branch only — NEVER connect to audioCtx.destination!
      // Keeps <audio> 100% in the browser's native OS media pipeline for lock-screen continuity.
      captureStreamSource.connect(analysisFilterNode);
      routingMode = 'capture-stream';
      return true;
    } catch (_) {
      return false;
    }
  }

  function bindAudioEvents(el) {
    el.addEventListener('playing', () => {
      if (el !== audioEl || partyMode) return;
      reconnectAttempt = 0;
      clearTimers();
      setStatus('playing');
      // Smooth 90ms click-free fade-in on stream start / station switch
      if (!ios) {
        rampElementVolume(currentVolume, 90);
      }
      // Attach non-hijacking parallel captureStream analysis tap once media tracks exist
      if (analysisReady && supportsCaptureStream(el) && !document.hidden) {
        ensureAudioContextRunning();
        tapCaptureStreamForAnalysis();
      }
    });

    el.addEventListener('timeupdate', () => {
      if (el !== audioEl || partyMode) return;
      if (status === 'playing') clearStallWatchdog();
    });

    el.addEventListener('waiting', () => {
      if (el !== audioEl || partyMode || !shouldPlay || isSwitching) return;
      if (status !== 'reconnecting') {
        setStatus('connecting');
        armSignalLostGrace();
      }
      armStallWatchdog();
    });

    el.addEventListener('stalled', () => {
      if (el !== audioEl || partyMode || !shouldPlay || isSwitching) return;
      armSignalLostGrace();
      armStallWatchdog();
    });

    el.addEventListener('ended', () => {
      if (el !== audioEl || partyMode || !shouldPlay || isSwitching) return;
      scheduleReconnect({ quiet: true });
    });

    el.addEventListener('error', () => {
      if (el !== audioEl || partyMode || !shouldPlay || isSwitching) return;
      scheduleReconnect({ quiet: true });
    });

    el.addEventListener('pause', () => {
      if (el !== audioEl || partyMode || isSwitching) return;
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
    if (!audioEl || !mount || partyMode) return;
    setAudioSessionPlayback();
    cancelVolumeRamp();
    streamGen += 1;
    const gen = streamGen;
    clearTimers({ keepSignalGrace: preserveGrace });
    currentMount = mount;
    if (!preserveGrace) {
      setStatus('connecting');
    }
    armSignalLostGrace();

    disconnectCaptureStream();

    isSwitching = true;
    try {
      // Tear down any previous HTTP stream socket cleanly before opening the new mount
      audioEl.pause();
      audioEl.removeAttribute('src');
      audioEl.load();
      if (!ios) {
        // Start near zero for click-free fade-in when 'playing' fires
        audioEl.volume = 0.001;
      }
      audioEl.src = cacheBustedURL(mount);
      audioEl.load();
    } finally {
      isSwitching = false;
    }

    armStallWatchdog();
    const p = audioEl.play();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        if (gen !== streamGen || !shouldPlay) return;
        if (err && err.name === 'AbortError') return;
        scheduleReconnect({ quiet: true });
      });
    }
  }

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

  function ensureAnalysisNodes() {
    if (!audioCtx) return;
    if (!analyserNode) {
      analyserNode = audioCtx.createAnalyser();
      // 2048 FFT gives ~23.4 Hz/bin @ 48 kHz (4-5 distinct bins in 35-130 Hz sub-bass/kick range, zero extra CPU load)
      analyserNode.fftSize = 2048;
      // Smooth 0.74 time constant tracks musical sub-bass/kick flow cleanly without nervous flicker
      analyserNode.smoothingTimeConstant = 0.74;
    }
    if (!analysisFilterNode) {
      analysisFilterNode = audioCtx.createBiquadFilter();
      applyEQParamsToNode(analysisFilterNode, currentAnalysisEQ);
    }
    if (!analysisCompressorNode && typeof audioCtx.createDynamicsCompressor === 'function') {
      // Gentle soft-knee safety limiter on the parallel analysis branch ONLY (never touches audible playback):
      // preserves natural musical dynamics for Butterchurn while taming sudden peak clips/flashes.
      analysisCompressorNode = audioCtx.createDynamicsCompressor();
      analysisCompressorNode.threshold.value = -14;
      analysisCompressorNode.knee.value = 18;
      analysisCompressorNode.ratio.value = 3;
      analysisCompressorNode.attack.value = 0.008;
      analysisCompressorNode.release.value = 0.22;
    }
    if (!analysisGainNode) {
      analysisGainNode = audioCtx.createGain();
      analysisGainNode.gain.value = currentAnalysisGain;
      if (analysisCompressorNode) {
        analysisFilterNode.connect(analysisCompressorNode);
        analysisCompressorNode.connect(analysisGainNode);
      } else {
        analysisFilterNode.connect(analysisGainNode);
      }
      analysisGainNode.connect(analyserNode);
    }
  }

  /**
   * Synchronously prepares Web Audio analysis inside a user gesture WITHOUT hijacking
   * <audio>'s native OS playback pipeline on mobile:
   *  - Android Chrome / Desktop Chrome / Firefox: uses non-hijacking `captureStream()`
   *    into `createMediaStreamSource()` -> analysis branch only (never touches destination).
   *  - iOS Safari: keeps `<audio>` 100% unbound so iOS native lock-screen playback NEVER stops;
   *    still provides AudioContext for Butterchurn rendering while screen is awake.
   *  - Legacy desktop without captureStream: falls back to `createMediaElementSource`.
   */
  function attachWebAudioSync() {
    if (analysisReady && audioCtx && audioCtx.state !== 'closed') {
      ensureAudioContextRunning();
      if (supportsCaptureStream(audioEl) && !captureStreamSource && audioEl && !audioEl.paused) {
        tapCaptureStreamForAnalysis();
      }
      return analyserNode;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;

    try {
      if (!audioCtx || audioCtx.state === 'closed') {
        audioCtx = new Ctx();
      }
      ensureAnalysisNodes();

      if (ios) {
        // NEVER bind <audio> via createMediaElementSource on iOS Safari —
        // doing so causes iOS WebKit to kill audio when the screen locks!
        webAudioBound = false;
        routingMode = 'native-ios-unbound';
      } else if (supportsCaptureStream(audioEl)) {
        // Non-hijacking parallel stream tap — <audio> plays natively through OS media pipeline!
        webAudioBound = false;
        routingMode = 'capture-stream';
        if (audioEl && !audioEl.paused) {
          tapCaptureStreamForAnalysis();
        }
      } else if (audioEl && !webAudioBound) {
        sourceNode = audioCtx.createMediaElementSource(audioEl);
        sourceNode.connect(audioCtx.destination);
        sourceNode.connect(analysisFilterNode);
        webAudioBound = true;
        routingMode = 'media-element';
      }

      analysisReady = true;
      ensureAudioContextRunning();
      if (onAnalyserChange) onAnalyserChange(analyserNode);
      if (onAudioGraphChange) {
        onAudioGraphChange({
          context: audioCtx,
          analyser: analyserNode,
          source: sourceNode || captureStreamSource || analysisFilterNode,
          analysisNode: analysisGainNode,
        });
      }
      return analyserNode;
    } catch (_) {
      webAudioBound = false;
      analysisReady = false;
      routingMode = 'unbound';
      analysisFilterNode = null;
      analysisCompressorNode = null;
      analysisGainNode = null;
      analyserNode = null;
      if (onAnalyserChange) onAnalyserChange(null);
      if (onAudioGraphChange) {
        onAudioGraphChange({ context: null, analyser: null, source: null, analysisNode: null });
      }
      return null;
    }
  }

  function setAnalysisGain(gain) {
    const clamped = Math.max(0.25, Math.min(2.2, Number(gain) || 1.0));
    currentAnalysisGain = clamped;
    if (analysisGainNode && audioCtx) {
      try {
        analysisGainNode.gain.setTargetAtTime(clamped, audioCtx.currentTime, 0.08);
      } catch (_) {
        analysisGainNode.gain.value = clamped;
      }
    }
  }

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
   * Detaches Web Audio completely. If `<audio>` was never hijacked (captureStream / iOS native),
   * simply closes the analysis AudioContext WITHOUT interrupting `<audio>` playback!
   * Only replaces `<audio>` if `createMediaElementSource` had bound it.
   */
  function detachWebAudio() {
    if (!analysisReady && !webAudioBound && !audioCtx) return;

    const wasBoundElement = webAudioBound;
    const wasPlaying = shouldPlay;
    const mount = currentMount;

    disconnectCaptureStream();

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
    if (analysisCompressorNode) {
      try {
        analysisCompressorNode.disconnect();
      } catch (_) {
        // Ignore
      }
      analysisCompressorNode = null;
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
    analysisReady = false;
    routingMode = 'unbound';

    if (onAnalyserChange) onAnalyserChange(null);
    if (onAudioGraphChange) {
      onAudioGraphChange({ context: null, analyser: null, source: null, analysisNode: null });
    }

    if (wasBoundElement && audioEl) {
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

      if (wasPlaying && mount) {
        shouldPlay = true;
        startStream(mount);
      }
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
    const setHandler = (action, fn) => {
      try {
        navigator.mediaSession.setActionHandler(action, fn);
      } catch (_) {
        // Ignore unsupported actions
      }
    };
    setHandler('play', () => {
      if (onMediaSessionAction) {
        onMediaSessionAction('play');
        return;
      }
      if (currentMount) {
        shouldPlay = true;
        startStream(currentMount);
      }
    });
    setHandler('pause', () => {
      if (onMediaSessionAction) {
        onMediaSessionAction('pause');
        return;
      }
      pause();
    });
    setHandler('stop', () => {
      if (onMediaSessionAction) {
        onMediaSessionAction('stop');
        return;
      }
      pause();
    });
    setHandler('previoustrack', () => {
      if (onMediaSessionAction) onMediaSessionAction('previoustrack');
    });
    setHandler('nexttrack', () => {
      if (onMediaSessionAction) onMediaSessionAction('nexttrack');
    });
  }

  initMediaSession();

  function disconnectPartyNodes() {
    if (partyWorkletNode) {
      try {
        partyWorkletNode.disconnect();
      } catch (_) {
        // Ignore
      }
      partyWorkletNode = null;
    }
    if (partyMasterGain) {
      try {
        partyMasterGain.disconnect();
      } catch (_) {
        // Ignore
      }
      partyMasterGain = null;
    }
  }

  /**
   * Synchronously prepares AudioContext + master GainNode + analysis branch + silent
   * same-origin keepalive <audio> inside a user tap/click handler BEFORE any await.
   */
  function enterPartyModeSync() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) {
      return { ok: false, reason: 'Web Audio API is unavailable in this browser.' };
    }
    if (typeof window.AudioWorkletNode !== 'function') {
      return {
        ok: false,
        reason: 'Party Mode requires HTTPS (Secure Context) with AudioWorklet support.',
      };
    }

    setAudioSessionPlayback();

    let createdFreshCtx = false;
    if (!audioCtx || audioCtx.state === 'closed') {
      try {
        audioCtx = new Ctx();
        createdFreshCtx = true;
      } catch (_) {
        return { ok: false, reason: 'Failed to create Web Audio context.' };
      }
    }

    if (!audioCtx.audioWorklet || typeof audioCtx.audioWorklet.addModule !== 'function') {
      if (createdFreshCtx) {
        try {
          audioCtx.close().catch(() => {});
        } catch (_) {
          // Ignore
        }
        audioCtx = null;
      }
      return {
        ok: false,
        reason: 'Party Mode requires HTTPS (Secure Context) with AudioWorklet support.',
      };
    }

    const hadGraph = Boolean(analyserNode && analysisFilterNode && analysisGainNode);
    ensureAnalysisNodes();
    analysisReady = true;

    // Disconnect captureStream tap while in Party Mode (Party worklet feeds analysis directly)
    disconnectCaptureStream();

    // Pause and unload normal <audio> Icecast element cleanly
    partyMode = true;
    routingMode = 'party-worklet';
    cancelVolumeRamp();
    streamGen += 1;
    clearTimers();
    if (audioEl) {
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
    }

    disconnectPartyNodes();
    partyMasterGain = audioCtx.createGain();
    const targetGain = ios ? 1.0 : currentVolume;
    const now = audioCtx.currentTime;
    try {
      partyMasterGain.gain.setValueAtTime(0.0001, now);
      partyMasterGain.gain.linearRampToValueAtTime(targetGain, now + 0.06);
    } catch (_) {
      partyMasterGain.gain.value = targetGain;
    }
    partyMasterGain.connect(audioCtx.destination);

    // Synchronous resume() + silent keepalive <audio> inside user gesture for Android/iOS MediaSession
    ensureAudioContextRunning();
    startPartyKeepalive();
    applySavedMediaMetadata();
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState = 'playing';
      } catch (_) {
        // Ignore
      }
    }

    if (createdFreshCtx || !hadGraph) {
      if (onAnalyserChange) onAnalyserChange(analyserNode);
      if (onAudioGraphChange) {
        onAudioGraphChange({
          context: audioCtx,
          analyser: analyserNode,
          source: partyMasterGain,
          analysisNode: analysisGainNode,
        });
      }
    }

    return { ok: true, context: audioCtx };
  }

  function attachPartyWorkletNode(node) {
    if (!partyMode || !node || !audioCtx) return;
    if (partyWorkletNode && partyWorkletNode !== node) {
      try {
        partyWorkletNode.disconnect();
      } catch (_) {
        // Ignore
      }
    }
    partyWorkletNode = node;
    if (partyMasterGain) {
      node.connect(partyMasterGain);
    }
    if (analysisFilterNode) {
      node.connect(analysisFilterNode);
    }
  }

  function exitPartyMode({ resumeNormal = true, withWebAudio = false, detachForTouch = false } = {}) {
    stopPartyKeepalive();
    disconnectPartyNodes();
    partyMode = false;

    if (detachForTouch || !withWebAudio) {
      shouldPlay = false;
      detachWebAudio();
      if (resumeNormal && currentMount) {
        play(currentMount, { withWebAudio: false });
      } else {
        setStatus('paused');
      }
      return;
    }

    // Returning to Normal Mode with visualizer ON:
    // Use captureStream / unbound iOS path (never hijack <audio> on mobile!)
    if (ios) {
      routingMode = 'native-ios-unbound';
    } else if (supportsCaptureStream(audioEl)) {
      routingMode = 'capture-stream';
    } else if (audioCtx && !webAudioBound && audioEl) {
      try {
        sourceNode = audioCtx.createMediaElementSource(audioEl);
        sourceNode.connect(audioCtx.destination);
        if (analysisFilterNode) {
          sourceNode.connect(analysisFilterNode);
        }
        webAudioBound = true;
        routingMode = 'media-element';
        if (onAudioGraphChange) {
          onAudioGraphChange({
            context: audioCtx,
            analyser: analyserNode,
            source: sourceNode,
            analysisNode: analysisGainNode,
          });
        }
      } catch (_) {
        shouldPlay = false;
        detachWebAudio();
      }
    }

    if (resumeNormal && currentMount) {
      play(currentMount, { withWebAudio });
    } else {
      shouldPlay = false;
      setStatus('paused');
    }
  }

  function setPartyPlaybackStatus(next) {
    if (!partyMode) return;
    setStatus(next);
    if (next === 'playing') {
      applySavedMediaMetadata();
      if (keepaliveEl && keepaliveEl.paused) {
        startPartyKeepalive();
      }
    }
  }

  function resumePartyAudioSync() {
    setAudioSessionPlayback();
    if (partyMode) {
      startPartyKeepalive();
      applySavedMediaMetadata();
      updatePlaybackState();
    }
    if (!audioCtx || audioCtx.state === 'closed') {
      return Promise.resolve(false);
    }
    if (audioCtx.state === 'running') {
      return Promise.resolve(true);
    }
    return audioCtx
      .resume()
      .then(() => Boolean(audioCtx && audioCtx.state === 'running'))
      .catch(() => false);
  }

  // Visibility lifecycle:
  // - In Normal Mode with non-hijacking routing (capture-stream or native-ios-unbound),
  //   suspend analysis AudioContext while screen is locked/hidden (saves battery, NEVER touches <audio>!)
  //   and resume cleanly when screen wakes.
  // - In Party Mode (or legacy media-element routing), NEVER suspend AudioContext on hide!
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (partyMode || routingMode === 'party-worklet') {
        // Strictly keep Party Mode AudioContext + keepalive MediaSession running in background / lock screen
        ensureAudioContextRunning();
        if (keepaliveEl && keepaliveEl.paused) {
          startPartyKeepalive();
        }
        updatePlaybackState();
        return;
      }
      if (!webAudioBound && audioCtx && audioCtx.state === 'running') {
        audioCtx.suspend().catch(() => {});
      }
    } else if (shouldPlay || partyMode) {
      ensureAudioContextRunning();
      if (partyMode) {
        if (keepaliveEl && keepaliveEl.paused) {
          startPartyKeepalive();
        }
        applySavedMediaMetadata();
        updatePlaybackState();
      } else if (analysisReady && supportsCaptureStream(audioEl) && audioEl && !audioEl.paused) {
        tapCaptureStreamForAnalysis();
      }
    }
  });

  // Safety net if AudioContext enters 'suspended' or 'interrupted'
  const resumeOnGesture = () => {
    if (shouldPlay || partyMode) {
      ensureAudioContextRunning();
    }
  };
  window.addEventListener('pointerdown', resumeOnGesture, { passive: true });
  window.addEventListener('keydown', resumeOnGesture, { passive: true });

  // Fast dead-connection teardown on tab close/reload so Icecast drops the listener immediately
  window.addEventListener('pagehide', () => {
    cancelVolumeRamp();
    clearTimers();
    stopPartyKeepalive();
    if (audioEl) {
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
    }
  });

  function play(mount, { withWebAudio = false } = {}) {
    if (mount) currentMount = mount;
    if (!currentMount || partyMode) return;
    shouldPlay = true;
    reconnectAttempt = 0;
    setAudioSessionPlayback();

    if (withWebAudio) {
      attachWebAudioSync();
    }
    startStream(currentMount);
  }

  function immediateHardPause() {
    cancelVolumeRamp();
    streamGen += 1;
    shouldPlay = false;
    clearTimers();
    disconnectCaptureStream();
    if (audioEl) {
      isSwitching = true;
      try {
        audioEl.pause();
        // Drop live buffer & close Icecast HTTP stream cleanly so listener count updates immediately
        audioEl.removeAttribute('src');
        audioEl.load();
        if (!ios) audioEl.volume = currentVolume;
      } finally {
        isSwitching = false;
      }
    }
    setStatus('paused');
  }

  function pause({ rampMs = 90 } = {}) {
    if (partyMode) return;
    shouldPlay = false;
    clearTimers();
    if (!audioEl || ios || audioEl.paused || rampMs <= 0) {
      immediateHardPause();
      return;
    }
    rampElementVolume(0.001, rampMs, () => {
      if (!shouldPlay && !partyMode) {
        immediateHardPause();
      }
    });
  }

  /**
   * Smoothly fades out audio over durationMs (used by Sleep Timer) and invokes onComplete.
   * Restores saved currentVolume after pause so subsequent playback isn't muted.
   */
  function fadeOutAndPause(durationMs = 2400, onComplete) {
    const ms = Math.max(150, Number(durationMs) || 2400);
    if (partyMode && partyMasterGain && audioCtx && !ios) {
      try {
        const now = audioCtx.currentTime;
        partyMasterGain.gain.cancelScheduledValues(now);
        partyMasterGain.gain.setValueAtTime(Math.max(0.0001, partyMasterGain.gain.value), now);
        partyMasterGain.gain.linearRampToValueAtTime(0.0001, now + ms / 1000);
      } catch (_) {
        // Ignore ramp errors
      }
      cancelVolumeRamp();
      rampTimerId = window.setTimeout(() => {
        rampTimerId = null;
        if (onComplete) onComplete();
      }, ms);
      return;
    }
    if (!partyMode && audioEl && !audioEl.paused && !ios) {
      shouldPlay = false;
      clearTimers();
      rampElementVolume(0.001, ms, () => {
        immediateHardPause();
        if (onComplete) onComplete();
      });
      return;
    }
    immediateHardPause();
    if (onComplete) onComplete();
  }

  function togglePlay({ withWebAudio = false } = {}) {
    if (partyMode) return false;
    if (shouldPlay && (status === 'playing' || status === 'connecting' || status === 'reconnecting')) {
      pause();
      return false;
    }
    play(currentMount, { withWebAudio });
    return true;
  }

  function switchStation(mount, { autoPlay = true, withWebAudio = false } = {}) {
    currentMount = mount;
    if (partyMode) return;
    if (autoPlay && shouldPlay) {
      play(mount, { withWebAudio });
    }
  }

  function setMount(mount) {
    if (mount) currentMount = mount;
  }

  function setVolume(vol) {
    cancelVolumeRamp();
    currentVolume = Math.max(0, Math.min(1, Number(vol) || 0));
    if (!ios && audioEl) {
      audioEl.volume = currentVolume;
    }
    if (!ios && partyMasterGain && audioCtx) {
      try {
        partyMasterGain.gain.setTargetAtTime(currentVolume, audioCtx.currentTime, 0.02);
      } catch (_) {
        partyMasterGain.gain.value = currentVolume;
      }
    }
  }

  function updateMediaSessionMetadata(station, nowPlaying, siteName) {
    if (!('mediaSession' in navigator) || typeof window.MediaMetadata !== 'function') return;
    const parts = normalizeTrackParts(nowPlaying);
    const title = parts.title || (station ? station.name : siteName);
    const artist = parts.artist || (station ? `${siteName} — ${station.name}` : siteName);
    const album = station ? `${siteName} — ${station.name}` : siteName;
    const artwork = [];

    if (nowPlaying && nowPlaying.cover) {
      try {
        const absUrl = new URL(nowPlaying.cover, window.location.origin).href;
        artwork.push({ src: absUrl, sizes: '300x300', type: 'image/webp' });
      } catch (_) {
        // Ignore invalid URL
      }
    }
    // Always provide official radio muega cicada icon fallback artwork
    if (artwork.length === 0) {
      try {
        artwork.push(
          { src: new URL('/icons/icon-512.png?v=2', window.location.origin).href, sizes: '512x512', type: 'image/png' },
          { src: new URL('/icons/icon-192.png?v=2', window.location.origin).href, sizes: '192x192', type: 'image/png' },
        );
      } catch (_) {
        // Ignore
      }
    }

    lastMediaMetadataInit = {
      title,
      artist,
      album,
      artwork,
    };

    applySavedMediaMetadata();
  }

  return {
    play,
    pause,
    fadeOutAndPause,
    togglePlay,
    switchStation,
    setMount,
    setVolume,
    setAnalysisGain,
    setAnalysisEQ,
    attachWebAudioSync,
    detachWebAudio,
    enterPartyModeSync,
    attachPartyWorkletNode,
    exitPartyMode,
    setPartyPlaybackStatus,
    resumePartyAudioSync,
    updateMediaSessionMetadata,
    getStatus: () => status,
    isPlaying: () => shouldPlay || partyMode,
    isPartyMode: () => partyMode,
    isWebAudioBound: () => webAudioBound,
    isKeepalivePlaying: () => Boolean(keepaliveEl && !keepaliveEl.paused && !keepaliveEl.ended),
    getRoutingMode: () => routingMode,
    getAudioContext: () => audioCtx,
    getAnalyser: () => analyserNode,
    getVolume: () => currentVolume,
  };
}
