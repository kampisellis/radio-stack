/* party.js — Opt-in Party Mode controller: NTP min-RTT clock sync, cross-browser
 * trimmed-mean AudioContext anchor calibration, automatic network/device/tab re-sync,
 * segment fetch loop (410/401/503 resilience), Wake Lock, Worker <-> Worklet zero-copy pipeline. */

// Persisted per-device speaker/Bluetooth calibration offset (survives station switches, reconnects, Party OFF->ON & reloads)
const USER_CALIB_STORAGE_KEY = 'radio_party_user_calib_ms_v1';
const USER_CALIB_MIN_MS = -500;
const USER_CALIB_MAX_MS = 500;

function loadSavedUserCalibMs() {
  try {
    const raw = window.localStorage.getItem(USER_CALIB_STORAGE_KEY);
    if (raw === null || raw === '') return 0;
    const n = Number(raw);
    if (!Number.isFinite(n)) return 0;
    return Math.round(Math.max(USER_CALIB_MIN_MS, Math.min(USER_CALIB_MAX_MS, n)));
  } catch (_) {
    return 0;
  }
}

function persistUserCalibMs(ms) {
  try {
    window.localStorage.setItem(USER_CALIB_STORAGE_KEY, String(ms));
  } catch (_) {
    // Ignore storage privacy errors
  }
}

const INITIAL_NTP_PROBES = 8; // 1 cold discarded + 7 warm probes (~600 ms total)
const INITIAL_NTP_INTERVAL_MS = 85;
const FAST_RESYNC_PROBES = 5; // Fast mini clock re-burst on network/tab/audio recovery
const FAST_RESYNC_INTERVAL_MS = 100;
const FAST_RESYNC_COOLDOWN_MS = 1500;

const RESYNC_INTERVAL_MS = 17000;
const RESYNC_PROBES = 3;
const RESYNC_PROBE_INTERVAL_MS = 110;
const RESYNC_EMA_ALPHA = 0.08;
const RESYNC_CLAMP_MS = 1.5;

const CLOCK_ANCHOR_PUSH_MS = 250;
const ANCHOR_CALIB_SAMPLES = 7; // Startup burst (~270 ms, overlapped with NTP + /join)
const ANCHOR_RECALIB_SAMPLES = 5; // Fast re-calibration burst on device/latency change
const ANCHOR_SAMPLE_INTERVAL_MS = 45; // Coprime to 10.67 ms / 21.33 ms audio callbacks
const ANCHOR_WINDOW_SIZE = 7; // Rolling window size for periodic trimmed-mean filtering
const LATENCY_STEP_THRESHOLD_MS = 20.0; // Snap-recalibrate on real device/BT jumps (>=20 ms); absorb small 8 ms buffer wobbles smoothly
const DEVICE_CHANGE_DEBOUNCE_MS = 350;

const WORKER_URL = '/js/party-worker.js';
const WORKLET_URL = '/js/party-worklet.js';

// Track AudioContexts that already registered 'party-playout-processor'
const loadedWorkletContexts = new WeakMap();

function clamp(val, min, max) {
  return val < min ? min : val > max ? max : val;
}

function median(values) {
  if (!values || values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function trimmedMean(values) {
  if (!values || values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const n = sorted.length;
  // Drop extreme outliers (2 from each end for n>=7, 1 for n>=5) to cancel quantum jitter
  const trim = n >= 7 ? 2 : n >= 5 ? 1 : 0;
  let sum = 0;
  let count = 0;
  for (let i = trim; i < n - trim; i++) {
    sum += sorted[i];
    count += 1;
  }
  return count > 0 ? sum / count : sorted[Math.floor(n / 2)];
}

function computeClockJitterMs(probes) {
  if (!probes || probes.length < 2) return 0;
  const best = probes
    .slice()
    .sort((a, b) => a.rtt - b.rtt)
    .slice(0, Math.min(5, probes.length));
  const offsets = best.map((p) => p.monoOffset);
  const med = median(offsets);
  const absDevs = offsets.map((o) => Math.abs(o - med));
  // Robust sigma estimate from MAD (1.4826 * MAD)
  return Math.max(0, median(absDevs) * 1.4826);
}

function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve(false);
      return;
    }
    const timer = window.setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function ensureWorkletModule(audioCtx) {
  let p = loadedWorkletContexts.get(audioCtx);
  if (!p) {
    p = audioCtx.audioWorklet.addModule(WORKLET_URL).catch((err) => {
      loadedWorkletContexts.delete(audioCtx);
      throw err;
    });
    loadedWorkletContexts.set(audioCtx, p);
  }
  return p;
}

export function createPartyController({ audio, onStateChange, onTelemetry, onBeepPulse, getNormalAudioOptions }) {
  let active = false;
  let status = 'idle'; // idle | joining | syncing | buffering | playing | reconnecting
  let statusDetail = '';
  let sessionGen = 0;

  // Persistent per-device manual calibration (NEVER cleared on station switch, reconnect, or leave)
  let userCalibMs = loadSavedUserCalibMs();
  let beepEnabled = false;

  // Session & station state
  let stationSlug = '';
  let sid = '';
  let epochId = '';
  let segMs = 500;
  let targetDelayMs = 2500;
  let partyListeners = 0;
  let nextSeq = 1;
  let forceDiscontinuity = true;

  // NTP-style clock sync state
  let clockSynced = false;
  let resyncing = false;
  let serverMonoOffsetMs = 0; // serverMonoMs ~= performance.now() + serverMonoOffsetMs
  let serverWallOffsetMs = 0; // serverWallMs ~= performance.now() + serverWallOffsetMs
  let baselineMinRttMs = 50;
  let minRttMs = 0;
  let lastRttMs = 0;
  let clockJitterMs = 0;
  let highRttStreak = 0;
  let lastFastReburstMs = 0;
  let fastReburstInFlight = false;

  // Cross-browser AudioContext anchor & latency tracking
  let anchorWindow = []; // Rolling readings: { anchorPerfMs, hwLatencyMs, propLatMs, latencySource }
  let activeAnchorPerfMs = 0;
  let hasFilteredAnchor = false;
  let activeLatencySource = 'fallback'; // 'outputTimestamp' | 'fallback'
  let activeHwLatencyMs = 0;
  let lastPropLatMs = 0;
  let latencyStepStreak = 0;
  let anchorRecalibInFlight = false;
  let deviceChangeTimer = null;

  // Wake Lock & AudioContext state
  let wakeLockSentinel = null;
  let wakeLockState = 'idle'; // idle | active | failed | unsupported
  let lastAudioCtxState = 'none';
  let gestureResumeHandler = null;

  // Audio/Worker/Worklet handles
  let audioCtx = null;
  let worker = null;
  let workletNode = null;
  let stateChangeHandler = null;
  let fetchAbort = null;
  let ntpAbort = null;
  let reburstAbort = null;
  let anchorRecalibAbort = null;
  let resyncTimer = null;
  let anchorTimer = null;

  // Live telemetry snapshot
  let telemetry = {
    state: 'idle',
    pllErrMs: 0,
    resamplePpm: 0,
    bufferHeadroomMs: 0,
    underruns: 0,
    resyncs: 0,
    playoutMonoMs: 0,
    rttMs: 0,
    rttMinMs: 0,
    clockJitterMs: 0,
    hwLatencyMs: 0,
    latencySource: 'fallback',
    lastSeq: 0,
    segmentsDecoded: 0,
    decodeErrors: 0,
  };

  function getAudioContextState() {
    if (!audioCtx) return 'none';
    return audioCtx.state || 'none';
  }

  function buildStateSnapshot() {
    return {
      active,
      status,
      detail: statusDetail,
      resyncing,
      station: stationSlug,
      sid,
      epochId,
      partyListeners,
      targetDelayMs,
      clockSynced,
      rttMs: lastRttMs,
      rttMinMs: minRttMs,
      clockJitterMs,
      hwLatencyMs: activeHwLatencyMs,
      latencySource: activeLatencySource,
      userCalibMs,
      beepEnabled,
      wakeLockState,
      audioContextState: getAudioContextState(),
      sampleRate: audioCtx ? audioCtx.sampleRate || 0 : 0,
      telemetry: { ...telemetry },
    };
  }

  function emitState(nextStatus, detail = '') {
    status = nextStatus;
    statusDetail = detail;
    if (onStateChange) {
      onStateChange(buildStateSnapshot());
    }
  }

  function emitTelemetry() {
    telemetry.rttMs = lastRttMs;
    telemetry.rttMinMs = minRttMs;
    telemetry.clockJitterMs = clockJitterMs;
    telemetry.hwLatencyMs = activeHwLatencyMs;
    telemetry.latencySource = activeLatencySource;
    if (onTelemetry) {
      onTelemetry({ ...telemetry });
    }
  }

  function resolveNormalAudioOptions() {
    if (typeof getNormalAudioOptions === 'function') {
      const opts = getNormalAudioOptions();
      if (opts && typeof opts === 'object') return opts;
    }
    return { withWebAudio: false, detachForTouch: false };
  }

  function fallbackToNormalAudio(reason) {
    console.warn('[party]', reason);
    const opts = resolveNormalAudioOptions();
    leave({
      resumeNormal: true,
      withWebAudio: Boolean(opts.withWebAudio),
      detachForTouch: Boolean(opts.detachForTouch),
    });
  }

  function clearTimers() {
    if (resyncTimer !== null) {
      window.clearInterval(resyncTimer);
      resyncTimer = null;
    }
    if (anchorTimer !== null) {
      window.clearInterval(anchorTimer);
      anchorTimer = null;
    }
    if (deviceChangeTimer !== null) {
      window.clearTimeout(deviceChangeTimer);
      deviceChangeTimer = null;
    }
  }

  function abortControllerSafe(ctrl) {
    if (!ctrl) return;
    try {
      ctrl.abort();
    } catch (_) {
      // Ignore
    }
  }

  function abortAsyncWork() {
    abortControllerSafe(fetchAbort);
    fetchAbort = null;
    abortControllerSafe(ntpAbort);
    ntpAbort = null;
    abortControllerSafe(reburstAbort);
    reburstAbort = null;
    abortControllerSafe(anchorRecalibAbort);
    anchorRecalibAbort = null;
    fastReburstInFlight = false;
    anchorRecalibInFlight = false;
    resyncing = false;
  }

  // --- Screen Wake Lock API ---

  async function acquireWakeLock() {
    if (!active || document.hidden) return;
    if (
      typeof navigator === 'undefined' ||
      !navigator.wakeLock ||
      typeof navigator.wakeLock.request !== 'function'
    ) {
      wakeLockState = 'unsupported';
      return;
    }
    if (wakeLockSentinel) {
      wakeLockState = 'active';
      return;
    }
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (!active) {
        sentinel.release().catch(() => {});
        return;
      }
      wakeLockSentinel = sentinel;
      wakeLockState = 'active';
      sentinel.addEventListener('release', () => {
        if (wakeLockSentinel === sentinel) {
          wakeLockSentinel = null;
          if (active) {
            wakeLockState = 'failed';
          }
        }
      });
    } catch (_) {
      if (active) {
        wakeLockState = 'failed';
      }
    }
  }

  function releaseWakeLock() {
    wakeLockState = 'idle';
    if (!wakeLockSentinel) return;
    const s = wakeLockSentinel;
    wakeLockSentinel = null;
    try {
      s.release().catch(() => {});
    } catch (_) {
      // Ignore
    }
  }

  // --- NTP-Style Clock Sync (GET /api/party/time) ---

  async function runTimeProbe(signal) {
    const t0 = performance.now();
    const res = await fetch('/api/party/time', {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal,
    });
    const t1 = performance.now();
    if (!res.ok) {
      const err = new Error(`GET /api/party/time failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const monoMs = Number(data && data.mono_ms);
    const wallMs = Number(data && data.wall_ms);
    const ep = typeof (data && data.epoch_id) === 'string' ? data.epoch_id : '';
    if (!Number.isFinite(monoMs) || !Number.isFinite(wallMs)) {
      throw new Error('Invalid /api/party/time payload');
    }
    const rtt = Math.max(0, t1 - t0);
    const tMid = (t0 + t1) * 0.5;
    return {
      rtt,
      monoOffset: monoMs - tMid,
      wallOffset: wallMs - tMid,
      epochId: ep,
    };
  }

  function summarizeNtpProbes(probes) {
    const sortedByRtt = probes.slice().sort((a, b) => a.rtt - b.rtt);
    const best = sortedByRtt.slice(0, Math.min(3, sortedByRtt.length));
    const byMono = best.slice().sort((a, b) => a.monoOffset - b.monoOffset);
    const byWall = best.slice().sort((a, b) => a.wallOffset - b.wallOffset);
    const midIdx = Math.floor(best.length / 2);
    return {
      minRtt: best[0].rtt,
      monoOffset: byMono[midIdx].monoOffset,
      wallOffset: byWall[midIdx].wallOffset,
      epochId: byMono[midIdx].epochId || best[0].epochId,
      jitterMs: computeClockJitterMs(sortedByRtt),
    };
  }

  async function initialClockSync(gen, signal) {
    const probes = [];
    for (let i = 0; i < INITIAL_NTP_PROBES; i++) {
      if (!active || gen !== sessionGen || (signal && signal.aborted)) return false;
      const start = performance.now();
      try {
        const probe = await runTimeProbe(signal);
        // Discard 1st cold probe (TCP/TLS warm-up), keep probes 2..N
        if (i > 0) {
          probes.push(probe);
        }
      } catch (err) {
        if (err && err.name === 'AbortError') return false;
      }
      if (i < INITIAL_NTP_PROBES - 1) {
        const waitMs = Math.max(0, INITIAL_NTP_INTERVAL_MS - (performance.now() - start));
        if (waitMs > 0) {
          const ok = await abortableSleep(waitMs, signal);
          if (!ok) return false;
        }
      }
    }

    if (!active || gen !== sessionGen || probes.length === 0) return false;

    const summary = summarizeNtpProbes(probes);
    serverMonoOffsetMs = summary.monoOffset;
    serverWallOffsetMs = summary.wallOffset;
    baselineMinRttMs = Math.max(1.0, summary.minRtt);
    minRttMs = summary.minRtt;
    lastRttMs = summary.minRtt;
    clockJitterMs = summary.jitterMs;
    highRttStreak = 0;
    if (summary.epochId) {
      epochId = summary.epochId;
    }
    clockSynced = true;
    emitTelemetry();
    if (workletNode) {
      pushClockAnchor({ snap: true });
    }
    return true;
  }

  async function triggerFastClockReburst(gen, reason = 'event', { recalibrateAnchor = false, force = false } = {}) {
    if (!active || gen !== sessionGen) return;
    const now = performance.now();
    if (!force && (fastReburstInFlight || now - lastFastReburstMs < FAST_RESYNC_COOLDOWN_MS)) {
      if (recalibrateAnchor) {
        recalibrateAudioAnchor(gen, { snap: true });
      }
      return;
    }

    fastReburstInFlight = true;
    lastFastReburstMs = now;
    resyncing = true;
    emitState(status, statusDetail);

    abortControllerSafe(reburstAbort);
    reburstAbort = new AbortController();
    const signal = reburstAbort.signal;

    const anchorPromise = recalibrateAnchor
      ? calibrateAudioAnchor(gen, signal, {
          sampleCount: ANCHOR_RECALIB_SAMPLES,
          waitForWarmup: false,
        })
      : Promise.resolve(null);

    try {
      const probes = [];
      for (let i = 0; i < FAST_RESYNC_PROBES; i++) {
        if (!active || gen !== sessionGen || signal.aborted) return;
        const start = performance.now();
        try {
          const probe = await runTimeProbe(signal);
          probes.push(probe);
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
        if (i < FAST_RESYNC_PROBES - 1) {
          const waitMs = Math.max(0, FAST_RESYNC_INTERVAL_MS - (performance.now() - start));
          if (waitMs > 0) {
            const ok = await abortableSleep(waitMs, signal);
            if (!ok) return;
          }
        }
      }

      await anchorPromise;
      if (!active || gen !== sessionGen || signal.aborted || probes.length === 0) return;

      const summary = summarizeNtpProbes(probes);
      lastRttMs = summary.minRtt;
      minRttMs = minRttMs > 0 ? Math.min(minRttMs, summary.minRtt) : summary.minRtt;
      baselineMinRttMs = Math.max(1.0, summary.minRtt);
      clockJitterMs = summary.jitterMs;
      highRttStreak = 0;

      // Detect server restart (epoch_id changed)
      if (summary.epochId && epochId && summary.epochId !== epochId) {
        epochId = summary.epochId;
        serverMonoOffsetMs = summary.monoOffset;
        serverWallOffsetMs = summary.wallOffset;
        clockSynced = true;
        pushClockAnchor({ snap: true });
        handleServerEpochChange(gen);
        return;
      }

      const deltaMono = summary.monoOffset - serverMonoOffsetMs;
      const deltaWall = summary.wallOffset - serverWallOffsetMs;
      if (!clockSynced || Math.abs(deltaMono) > 4.0 || reason === 'rtt-shift' || reason === 'rtt-drop') {
        serverMonoOffsetMs = summary.monoOffset;
        serverWallOffsetMs = summary.wallOffset;
        clockSynced = true;
        pushClockAnchor({ snap: Math.abs(deltaMono) > 8.0 || recalibrateAnchor });
      } else {
        // Modest fast blend when error is already small
        serverMonoOffsetMs += deltaMono * 0.5;
        serverWallOffsetMs += deltaWall * 0.5;
        pushClockAnchor({ snap: recalibrateAnchor });
      }
      emitTelemetry();
    } finally {
      if (gen === sessionGen) {
        fastReburstInFlight = false;
        resyncing = false;
        if (active) {
          emitState(status, statusDetail);
        }
      }
    }
  }

  async function periodicDriftResync(gen) {
    if (!active || gen !== sessionGen || fastReburstInFlight) return;
    abortControllerSafe(ntpAbort);
    ntpAbort = new AbortController();
    const signal = ntpAbort.signal;

    const samples = [];
    for (let i = 0; i < RESYNC_PROBES; i++) {
      if (!active || gen !== sessionGen || signal.aborted) return;
      const start = performance.now();
      try {
        const probe = await runTimeProbe(signal);
        samples.push(probe);
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
      if (i < RESYNC_PROBES - 1) {
        const waitMs = Math.max(0, RESYNC_PROBE_INTERVAL_MS - (performance.now() - start));
        if (waitMs > 0) {
          const ok = await abortableSleep(waitMs, signal);
          if (!ok) return;
        }
      }
    }

    if (!active || gen !== sessionGen || samples.length === 0) return;

    samples.sort((a, b) => a.rtt - b.rtt);
    const best = samples[0];
    lastRttMs = best.rtt;
    minRttMs = minRttMs > 0 ? Math.min(minRttMs, best.rtt) : best.rtt;
    if (samples.length >= 2) {
      const cycleJitter = computeClockJitterMs(samples);
      clockJitterMs = clockJitterMs * 0.65 + cycleJitter * 0.35;
    }

    // Detect server restart (epoch_id changed)
    if (best.epochId && epochId && best.epochId !== epochId) {
      epochId = best.epochId;
      serverMonoOffsetMs = best.monoOffset;
      serverWallOffsetMs = best.wallOffset;
      baselineMinRttMs = Math.max(1.0, best.rtt);
      minRttMs = best.rtt;
      highRttStreak = 0;
      pushClockAnchor({ snap: true });
      handleServerEpochChange(gen);
      return;
    }

    // Detect sharp baseline RTT step (e.g. Wi-Fi <-> 5G handoff when NetworkInformation API is absent)
    const rejectThreshold = 2 * Math.max(2.5, baselineMinRttMs);
    if (best.rtt > rejectThreshold) {
      highRttStreak += 1;
      emitTelemetry();
      if (highRttStreak >= 2) {
        highRttStreak = 0;
        triggerFastClockReburst(gen, 'rtt-shift');
      }
      return;
    }
    highRttStreak = 0;

    if (baselineMinRttMs > 15.0 && best.rtt < baselineMinRttMs * 0.5) {
      // Network got dramatically faster (e.g. 5G -> Wi-Fi) — re-burst immediately for tighter lock
      triggerFastClockReburst(gen, 'rtt-drop');
      return;
    }

    if (best.rtt < baselineMinRttMs) {
      baselineMinRttMs = Math.max(1.0, best.rtt);
    } else {
      // Very slow upward drift allowance if network conditions changed gradually
      baselineMinRttMs = baselineMinRttMs * 0.95 + best.rtt * 0.05;
    }

    const deltaMono = best.monoOffset - serverMonoOffsetMs;
    const deltaWall = best.wallOffset - serverWallOffsetMs;
    if (Math.abs(deltaMono) > 250) {
      // Large jump (sleep/wake) — run fast re-burst for clean re-lock
      serverMonoOffsetMs = best.monoOffset;
      serverWallOffsetMs = best.wallOffset;
      pushClockAnchor({ snap: true });
      triggerFastClockReburst(gen, 'jump');
    } else {
      // Slow EMA (alpha = 0.08), clamped to ±1.5 ms per cycle
      serverMonoOffsetMs += clamp(RESYNC_EMA_ALPHA * deltaMono, -RESYNC_CLAMP_MS, RESYNC_CLAMP_MS);
      serverWallOffsetMs += clamp(RESYNC_EMA_ALPHA * deltaWall, -RESYNC_CLAMP_MS, RESYNC_CLAMP_MS);
      pushClockAnchor({ snap: false });
    }
    emitTelemetry();
  }

  // --- Cross-Browser Paired AudioContext <-> Server Monotonic Clock Anchor ---

  /**
   * Takes one atomic reading of the AudioContext output timing.
   *
   * Strict non-double-counting rule:
   * - When getOutputTimestamp() returns valid (contextTime > 0, performanceTime > 0,
   *   |performanceTime - performance.now()| < 500 ms), its implied hardware pipeline
   *   latency is: impliedLatMs = (ts.performanceTime - perfNow) + (currentTime - ts.contextTime)*1000.
   * - Chromium AudioService already encodes baseLatency + outputLatency in getOutputTimestamp()
   *   (impliedLatMs ~= 25..50 ms): NEVER add baseLatency + outputLatency on top of it!
   * - Firefox/Gecko currently subtracts outputLatency from BOTH contextTime and performanceTime,
   *   cancelling pipeline latency out to impliedLatMs ~= 0 ms even when outputLatency > 4 ms.
   *   Detecting that cancellation mathematically (without UA sniffing) routes cleanly to the
   *   fallback path (raw performance.now() - currentTime*1000 + (baseLatency + outputLatency)*1000),
   *   eliminating the ~25-45 ms Chrome-vs-Firefox constant offset down to <1 ms.
   */
  function readRawAudioAnchor() {
    if (!audioCtx || audioCtx.state === 'closed') return null;
    const perfNow = performance.now();
    const curTimeSec = audioCtx.currentTime;
    if (!Number.isFinite(curTimeSec) || curTimeSec < 0) return null;

    const baseLatSec =
      Number.isFinite(audioCtx.baseLatency) && audioCtx.baseLatency > 0 && audioCtx.baseLatency < 0.5
        ? audioCtx.baseLatency
        : 0;
    const outLatSec =
      Number.isFinite(audioCtx.outputLatency) && audioCtx.outputLatency > 0 && audioCtx.outputLatency < 1.5
        ? audioCtx.outputLatency
        : 0;
    const propLatMs = (baseLatSec + outLatSec) * 1000;

    // Fallback anchor: raw (currentTime, performance.now()) + (baseLatency + outputLatency)
    const rawBasePerfMs = perfNow - curTimeSec * 1000;
    const fallbackAnchorPerfMs = rawBasePerfMs + propLatMs;

    let anchorPerfMs = fallbackAnchorPerfMs;
    let hwLatencyMs = propLatMs;
    let latencySource = 'fallback';

    if (typeof audioCtx.getOutputTimestamp === 'function') {
      try {
        const ts = audioCtx.getOutputTimestamp();
        if (
          ts &&
          Number.isFinite(ts.contextTime) &&
          ts.contextTime > 0 &&
          Number.isFinite(ts.performanceTime) &&
          ts.performanceTime > 0 &&
          Math.abs(ts.performanceTime - perfNow) < 500
        ) {
          const tsAnchorPerfMs = ts.performanceTime - ts.contextTime * 1000;
          const impliedLatMs = tsAnchorPerfMs - rawBasePerfMs;
          const cancelledOut = propLatMs >= 4.0 && impliedLatMs < Math.min(2.0, propLatMs * 0.25);

          if (!cancelledOut && impliedLatMs >= -5.0 && impliedLatMs < 1500.0) {
            anchorPerfMs = tsAnchorPerfMs;
            hwLatencyMs = Math.max(0, impliedLatMs);
            latencySource = 'outputTimestamp';
          }
        }
      } catch (_) {
        // Keep fallback path
      }
    }

    return {
      anchorPerfMs,
      hwLatencyMs,
      propLatMs,
      latencySource,
    };
  }

  function computeFilteredAnchor(samples) {
    if (!samples || samples.length === 0) return null;
    const tsSamples = samples.filter((s) => s.latencySource === 'outputTimestamp');
    const fbSamples = samples.filter((s) => s.latencySource === 'fallback');

    // Never blend outputTimestamp and fallback samples in the same trimmed mean
    const useTs = tsSamples.length > 0 && tsSamples.length >= Math.ceil(samples.length / 2);
    const chosen = useTs ? tsSamples : fbSamples.length > 0 ? fbSamples : samples;

    return {
      anchorPerfMs: trimmedMean(chosen.map((s) => s.anchorPerfMs)),
      hwLatencyMs: trimmedMean(chosen.map((s) => s.hwLatencyMs)),
      propLatMs: median(chosen.map((s) => s.propLatMs)),
      latencySource: useTs ? 'outputTimestamp' : 'fallback',
    };
  }

  function applyFilteredAnchor(filtered) {
    if (!filtered) return;
    activeAnchorPerfMs = filtered.anchorPerfMs;
    activeHwLatencyMs = filtered.hwLatencyMs;
    activeLatencySource = filtered.latencySource;
    lastPropLatMs = filtered.propLatMs;
    hasFilteredAnchor = true;
    telemetry.hwLatencyMs = activeHwLatencyMs;
    telemetry.latencySource = activeLatencySource;
  }

  async function calibrateAudioAnchor(
    gen,
    signal,
    { sampleCount = ANCHOR_CALIB_SAMPLES, waitForWarmup = true } = {},
  ) {
    if (!active || gen !== sessionGen || !audioCtx || audioCtx.state === 'closed') return null;

    // Give fresh AudioContext a brief warmup so Chromium populates getOutputTimestamp() & outputLatency
    if (waitForWarmup) {
      const waitDeadline = performance.now() + 260;
      while (active && gen === sessionGen && (!signal || !signal.aborted)) {
        if (!audioCtx || audioCtx.state === 'closed') return null;
        const readyNow = audioCtx.state === 'running' && audioCtx.currentTime > 0.03;
        if (readyNow || performance.now() >= waitDeadline) break;
        const ok = await abortableSleep(25, signal);
        if (!ok) return null;
      }
    }

    const collected = [];
    for (let i = 0; i < sampleCount; i++) {
      if (!active || gen !== sessionGen || (signal && signal.aborted)) return null;
      const start = performance.now();
      if (audioCtx && audioCtx.state === 'running') {
        const raw = readRawAudioAnchor();
        if (raw) collected.push(raw);
      }
      if (i < sampleCount - 1) {
        const waitMs = Math.max(0, ANCHOR_SAMPLE_INTERVAL_MS - (performance.now() - start));
        if (waitMs > 0) {
          const ok = await abortableSleep(waitMs, signal);
          if (!ok) return null;
        }
      }
    }

    if (!active || gen !== sessionGen || collected.length === 0) return null;

    anchorWindow = collected.slice(-ANCHOR_WINDOW_SIZE);
    latencyStepStreak = 0;
    const filtered = computeFilteredAnchor(anchorWindow);
    applyFilteredAnchor(filtered);
    return filtered;
  }

  async function recalibrateAudioAnchor(gen, { snap = true } = {}) {
    if (!active || gen !== sessionGen || anchorRecalibInFlight) return;
    if (!audioCtx || audioCtx.state !== 'running') return;

    anchorRecalibInFlight = true;
    abortControllerSafe(anchorRecalibAbort);
    anchorRecalibAbort = new AbortController();
    const signal = anchorRecalibAbort.signal;

    try {
      const filtered = await calibrateAudioAnchor(gen, signal, {
        sampleCount: ANCHOR_RECALIB_SAMPLES,
        waitForWarmup: false,
      });
      if (filtered && active && gen === sessionGen) {
        pushClockAnchor({ snap });
        emitTelemetry();
      }
    } finally {
      if (gen === sessionGen) {
        anchorRecalibInFlight = false;
      }
    }
  }

  function pushClockAnchor({ snap = false, sampleNew = false } = {}) {
    if (!workletNode || !active || !clockSynced || !audioCtx || audioCtx.state === 'closed') return;

    if (sampleNew && audioCtx.state === 'running') {
      const raw = readRawAudioAnchor();
      if (raw) {
        // Detect real output-device latency step (e.g. speaker <-> Bluetooth >=20 ms, or pre-play warmup step >=6 ms)
        const stepThresh = status !== 'playing' ? 6.0 : LATENCY_STEP_THRESHOLD_MS;
        const propChanged = hasFilteredAnchor && Math.abs(raw.propLatMs - lastPropLatMs) >= stepThresh;
        const hwChanged =
          hasFilteredAnchor && Math.abs(raw.hwLatencyMs - activeHwLatencyMs) >= stepThresh * 1.5;
        const upgradedToTs =
          hasFilteredAnchor && activeLatencySource === 'fallback' && raw.latencySource === 'outputTimestamp';

        if (propChanged || hwChanged || upgradedToTs) {
          latencyStepStreak += 1;
          // Before playback starts, recalibrate on the very first latency step so initial placement is exact
          const requiredStreak = status !== 'playing' ? 1 : 2;
          if (latencyStepStreak >= requiredStreak && !anchorRecalibInFlight) {
            latencyStepStreak = 0;
            recalibrateAudioAnchor(sessionGen, { snap: true });
            return;
          }
        } else {
          latencyStepStreak = 0;
        }

        anchorWindow.push(raw);
        if (anchorWindow.length > ANCHOR_WINDOW_SIZE) {
          anchorWindow.shift();
        }
        const filtered = computeFilteredAnchor(anchorWindow);
        applyFilteredAnchor(filtered);
      }
    } else if (!hasFilteredAnchor) {
      const raw = readRawAudioAnchor();
      if (raw) {
        anchorWindow = [raw];
        applyFilteredAnchor(computeFilteredAnchor(anchorWindow));
      }
    }

    if (!hasFilteredAnchor) return;

    try {
      workletNode.port.postMessage({
        type: 'clock-anchor',
        contextTime: 0,
        serverMonoMs: activeAnchorPerfMs + serverMonoOffsetMs,
        targetDelayMs,
        userCalibMs,
        snap: snap || status !== 'playing',
      });
    } catch (_) {
      // Ignore closed port
    }
  }

  function setUserCalibMs(nextMs) {
    const clamped = Math.round(clamp(Number(nextMs) || 0, USER_CALIB_MIN_MS, USER_CALIB_MAX_MS));
    userCalibMs = clamped;
    persistUserCalibMs(clamped);
    if (workletNode) {
      try {
        workletNode.port.postMessage({ type: 'set-calib', userCalibMs });
      } catch (_) {
        // Ignore closed port
      }
    }
    if (onStateChange) {
      onStateChange(buildStateSnapshot());
    }
    return userCalibMs;
  }

  function setBeepEnabled(enabled) {
    beepEnabled = Boolean(enabled) && active;
    if (workletNode) {
      try {
        workletNode.port.postMessage({ type: 'set-beep', enabled: beepEnabled });
      } catch (_) {
        // Ignore closed port
      }
    }
    if (onStateChange) {
      onStateChange(buildStateSnapshot());
    }
    return beepEnabled;
  }

  // --- Party API Helpers ---

  async function apiJoin(slug, prevSid, signal) {
    const res = await fetch(`/api/party/${encodeURIComponent(slug)}/join`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ prev_sid: prevSid || '' }),
      signal,
    });
    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      // Non-JSON body
    }
    if (!res.ok) {
      const msg = (data && typeof data.error === 'string' && data.error) || `Party join failed (${res.status})`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function apiLeaveKeepalive(leavingSid) {
    if (!leavingSid) return;
    try {
      fetch('/api/party/leave', {
        method: 'POST',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sid: leavingSid }),
      }).catch(() => {});
    } catch (_) {
      // Ignore unload network errors
    }
  }

  function computeStartSeq(headSeq, delayMs, segmentMs) {
    const h = Number(headSeq) || 1;
    const lookback = Math.ceil((Number(delayMs) || 2500) / Math.max(100, Number(segmentMs) || 500)) + 1;
    return Math.max(1, h - lookback);
  }

  function applyJoinMetadata(joinData) {
    sid = joinData.sid || '';
    epochId = joinData.epoch_id || epochId;
    segMs = Number(joinData.seg_ms) > 0 ? Number(joinData.seg_ms) : 500;
    targetDelayMs = Number(joinData.target_delay_ms) > 0 ? Number(joinData.target_delay_ms) : 2500;
    partyListeners = Number(joinData.party_listeners) || 1;
    nextSeq = computeStartSeq(joinData.head_seq, targetDelayMs, segMs);
    forceDiscontinuity = true;

    // Fallback seed only if NTP burst somehow returned nothing
    if (!clockSynced && Number.isFinite(Number(joinData.mono_ms)) && Number.isFinite(Number(joinData.wall_ms))) {
      const now = performance.now();
      serverMonoOffsetMs = Number(joinData.mono_ms) - now;
      serverWallOffsetMs = Number(joinData.wall_ms) - now;
      clockSynced = true;
      pushClockAnchor({ snap: true });
    }
  }

  async function silentRejoin(gen, signal) {
    const prev = sid;
    const joinData = await apiJoin(stationSlug, prev, signal);
    if (!active || gen !== sessionGen) {
      if (joinData && joinData.sid) apiLeaveKeepalive(joinData.sid);
      return false;
    }
    const prevHead = nextSeq;
    sid = joinData.sid || '';
    if (joinData.epoch_id && joinData.epoch_id !== epochId) {
      epochId = joinData.epoch_id;
      nextSeq = computeStartSeq(joinData.head_seq, targetDelayMs, segMs);
      forceDiscontinuity = true;
      resetPipelineBuffers(gen);
    } else if (Number(joinData.head_seq) > 0 && prevHead < Number(joinData.head_seq) - 24) {
      nextSeq = computeStartSeq(joinData.head_seq, targetDelayMs, segMs);
      forceDiscontinuity = true;
    }
    partyListeners = Number(joinData.party_listeners) || partyListeners;
    return true;
  }

  function resetPipelineBuffers(gen, { resetClock = false } = {}) {
    if (worker) {
      try {
        worker.postMessage({ type: 'reset', gen });
      } catch (_) {
        // Ignore
      }
    }
    if (workletNode) {
      try {
        workletNode.port.postMessage({
          type: 'reset',
          gen,
          targetDelayMs,
          userCalibMs,
          resetClock,
        });
      } catch (_) {
        // Ignore
      }
    }
  }

  function handleServerEpochChange(gen) {
    if (!active || gen !== sessionGen) return;
    abortControllerSafe(fetchAbort);
    resetPipelineBuffers(gen);
    fetchAbort = new AbortController();
    runSegmentFetchLoop(gen, fetchAbort.signal, { forceRejoinFirst: true });
  }

  // --- Segment Fetch Loop ---

  async function runSegmentFetchLoop(gen, signal, { forceRejoinFirst = false } = {}) {
    let backoffMs = 150;
    let needRejoin = forceRejoinFirst;

    while (active && gen === sessionGen && !signal.aborted) {
      try {
        if (needRejoin || !sid) {
          emitState('reconnecting', 'rejoining party session...');
          const ok = await silentRejoin(gen, signal);
          if (!ok) return;
          needRejoin = false;
          backoffMs = 150;
          emitState('buffering');
        }

        const reqSeq = nextSeq;
        const url = `/api/party/${encodeURIComponent(stationSlug)}/seg/${reqSeq}`;
        const res = await fetch(url, {
          method: 'GET',
          cache: 'no-store',
          headers: {
            'X-Party-Session': sid,
          },
          signal,
        });

        if (!active || gen !== sessionGen || signal.aborted) return;

        const hdrEpoch = res.headers.get('X-Party-Epoch-ID');
        if (hdrEpoch && epochId && hdrEpoch !== epochId) {
          // Server rebooted under a new epoch — resync clock and rejoin cleanly
          epochId = hdrEpoch;
          needRejoin = true;
          clockSynced = false;
          resetPipelineBuffers(gen, { resetClock: true });
          await initialClockSync(gen, signal);
          continue;
        }

        const hdrHeadRaw = res.headers.get('X-Party-Head-Seq');
        const hdrHeadSeq = hdrHeadRaw ? Number(hdrHeadRaw) : 0;

        if (res.status === 200) {
          const buf = await res.arrayBuffer();
          if (!active || gen !== sessionGen || signal.aborted) return;

          if (worker && buf.byteLength >= 32) {
            worker.postMessage(
              {
                type: 'decode',
                gen,
                seq: reqSeq,
                buffer: buf,
                forceDiscontinuity,
              },
              [buf],
            );
            forceDiscontinuity = false;
            telemetry.lastSeq = reqSeq;
          }

          nextSeq = reqSeq + 1;
          backoffMs = 150;
          continue;
        }

        if (res.status === 410) {
          // Segment expired — resync cleanly to X-Party-Head-Seq
          let headSeq = hdrHeadSeq;
          if (!headSeq) {
            try {
              const body = await res.json();
              headSeq = Number(body && body.head_seq) || 0;
            } catch (_) {
              // Ignore
            }
          }
          const targetStart = headSeq > 0 ? computeStartSeq(headSeq, targetDelayMs, segMs) : reqSeq + 1;
          nextSeq = headSeq > 0 ? Math.min(headSeq, Math.max(reqSeq + 1, targetStart)) : reqSeq + 1;
          forceDiscontinuity = true;
          backoffMs = 150;
          continue;
        }

        if (res.status === 401) {
          // IP changed (Wi-Fi <-> 5G handoff) or session TTL expired — silent re-POST /join + fast clock burst
          needRejoin = true;
          backoffMs = 150;
          triggerFastClockReburst(gen, 'session-handoff');
          continue;
        }

        if (res.status === 404) {
          // Future/out-of-range seq (e.g. ingest pipeline restarted and reset seq counter)
          if (hdrHeadSeq > 0) {
            nextSeq = computeStartSeq(hdrHeadSeq, targetDelayMs, segMs);
            forceDiscontinuity = true;
            resetPipelineBuffers(gen);
            backoffMs = 150;
            continue;
          }
          const ok = await abortableSleep(backoffMs, signal);
          if (!ok) return;
          backoffMs = Math.min(2000, Math.round(backoffMs * 1.5));
          continue;
        }

        if (res.status === 503) {
          // SegNotYet after bounded long-poll or transient ingest restart — idempotent retry
          if (hdrHeadSeq > 0 && hdrHeadSeq > reqSeq + 8) {
            nextSeq = computeStartSeq(hdrHeadSeq, targetDelayMs, segMs);
            forceDiscontinuity = true;
            backoffMs = 150;
            continue;
          }
          const ok = await abortableSleep(backoffMs, signal);
          if (!ok) return;
          backoffMs = Math.min(2000, Math.round(backoffMs * 1.4));
          continue;
        }

        if (res.status === 403 || res.status === 429) {
          console.warn('[party]', `Party stream rejected (${res.status})`);
          emitState('reconnecting', `Party stream rejected (${res.status})`);
          const ok = await abortableSleep(Math.max(1500, backoffMs), signal);
          if (!ok) return;
          backoffMs = Math.min(5000, backoffMs * 2);
          continue;
        }

        // Other unexpected status — back off and retry idempotently
        const ok = await abortableSleep(backoffMs, signal);
        if (!ok) return;
        backoffMs = Math.min(2500, Math.round(backoffMs * 1.5));
      } catch (err) {
        if (!active || gen !== sessionGen || signal.aborted || (err && err.name === 'AbortError')) {
          return;
        }
        emitState('reconnecting', 'network interrupted — retrying...');
        const ok = await abortableSleep(backoffMs, signal);
        if (!ok) return;
        backoffMs = Math.min(2500, Math.round(backoffMs * 1.5));
      }
    }
  }

  // --- Silent iOS Interruption Auto-Recovery (0 popups) ---

  function disarmGestureResume() {
    if (!gestureResumeHandler) return;
    document.removeEventListener('pointerdown', gestureResumeHandler, true);
    document.removeEventListener('keydown', gestureResumeHandler, true);
    gestureResumeHandler = null;
  }

  function armGestureResume(gen) {
    if (gestureResumeHandler || !active || gen !== sessionGen) return;
    const handler = () => {
      disarmGestureResume();
      if (!active || gen !== sessionGen) return;
      acquireWakeLock();
      // Synchronous AudioContext.resume() + Safari audioSession unlock inside user gesture
      audio.resumePartyAudioSync().then((running) => {
        if (!active || gen !== sessionGen) return;
        if (running) {
          triggerFastClockReburst(gen, 'gesture-resume', { recalibrateAnchor: true });
        } else if (audioCtx && (audioCtx.state === 'interrupted' || audioCtx.state === 'suspended')) {
          armGestureResume(gen);
        }
      });
    };
    gestureResumeHandler = handler;
    document.addEventListener('pointerdown', handler, { capture: true, passive: true });
    document.addEventListener('keydown', handler, { capture: true, passive: true });
  }

  // --- Worker & AudioWorklet Teardown ---

  function teardownPipeline() {
    disarmGestureResume();

    if (audioCtx && stateChangeHandler) {
      try {
        audioCtx.removeEventListener('statechange', stateChangeHandler);
      } catch (_) {
        // Ignore
      }
      stateChangeHandler = null;
    }

    if (workletNode) {
      try {
        workletNode.port.postMessage({ type: 'stop' });
      } catch (_) {
        // Ignore
      }
      try {
        workletNode.port.onmessage = null;
      } catch (_) {
        // Ignore
      }
      try {
        workletNode.disconnect();
      } catch (_) {
        // Ignore
      }
      workletNode = null;
    }

    if (worker) {
      try {
        worker.postMessage({ type: 'close' });
      } catch (_) {
        // Ignore
      }
      try {
        worker.terminate();
      } catch (_) {
        // Ignore
      }
      worker = null;
    }

    audioCtx = null;
    lastAudioCtxState = 'none';
  }

  function startAudioContextMonitoring(ctx, gen) {
    if (stateChangeHandler && audioCtx) {
      try {
        audioCtx.removeEventListener('statechange', stateChangeHandler);
      } catch (_) {
        // Ignore
      }
    }
    lastAudioCtxState = ctx ? ctx.state || 'none' : 'none';
    if (lastAudioCtxState === 'interrupted' || lastAudioCtxState === 'suspended') {
      armGestureResume(gen);
    }
    stateChangeHandler = () => {
      if (!active || gen !== sessionGen || !ctx) return;
      const prev = lastAudioCtxState;
      const next = ctx.state || 'none';
      lastAudioCtxState = next;

      if (next === 'running') {
        disarmGestureResume();
        if (prev === 'interrupted' || prev === 'suspended') {
          triggerFastClockReburst(gen, 'audio-resume', { recalibrateAnchor: true });
        } else {
          pushClockAnchor({ snap: true, sampleNew: true });
        }
      } else if (next === 'interrupted' || next === 'suspended') {
        // Arm silent one-shot document gesture recovery in case OS requires a tap after interruption
        armGestureResume(gen);
        if (!document.hidden) {
          audio.resumePartyAudioSync();
        }
      }
    };
    ctx.addEventListener('statechange', stateChangeHandler);
  }

  function bindWorkletTelemetry(node, gen) {
    node.port.onmessage = (ev) => {
      const m = ev.data;
      if (!m || typeof m !== 'object') return;
      if ((Number(m.gen) || 0) !== gen || !active) return;

      if (m.type === 'beep-pulse') {
        if (onBeepPulse) onBeepPulse();
        return;
      }
      if (m.type !== 'telemetry') return;

      telemetry.state = m.state;
      telemetry.pllErrMs = m.pllErrMs;
      telemetry.resamplePpm = m.resamplePpm;
      telemetry.bufferHeadroomMs = m.bufferHeadroomMs;
      telemetry.underruns = m.underruns;
      telemetry.resyncs = m.resyncs;
      telemetry.playoutMonoMs = m.playoutMonoMs;

      if (m.state === 'playing' && status !== 'playing') {
        emitState('playing');
      } else if (m.state === 'buffering' && status !== 'buffering' && status !== 'reconnecting') {
        emitState('buffering');
      } else if (m.state === 'underrun' && status === 'playing') {
        emitState('buffering', 'rebuffering...');
      }

      emitTelemetry();
    };
  }

  function startPeriodicTimers(gen) {
    clearTimers();
    anchorTimer = window.setInterval(() => {
      if (active && gen === sessionGen) {
        pushClockAnchor({ snap: false, sampleNew: true });
      }
    }, CLOCK_ANCHOR_PUSH_MS);

    resyncTimer = window.setInterval(() => {
      if (active && gen === sessionGen) {
        periodicDriftResync(gen);
      }
    }, RESYNC_INTERVAL_MS);
  }

  // --- Public Lifecycle: enter / switchStation / leave ---

  /**
   * Enters Party Mode for station `slug`.
   * MUST be invoked synchronously inside a user click/tap handler so AudioContext
   * creation & resume() succeed on iOS Safari before any await.
   */
  function enter(slug) {
    if (!slug) return Promise.resolve(false);

    // 1. Synchronous iOS gesture unlock + Secure Context / AudioWorklet guard (BEFORE any await!)
    const prep = audio.enterPartyModeSync();
    if (!prep || !prep.ok || !prep.context) {
      const reason =
        (prep && prep.reason) || 'Party Mode requires HTTPS (Secure Context) with AudioWorklet support.';
      console.warn('[party]', reason);
      active = false;
      if (!audio.isPlaying()) {
        const opts = resolveNormalAudioOptions();
        audio.play(null, { withWebAudio: Boolean(opts.withWebAudio) });
      }
      emitState('idle');
      return Promise.resolve(false);
    }

    // Tear down any prior party session cleanly (preserving prevSid for atomic swap)
    const prevSid = sid;
    abortAsyncWork();
    clearTimers();
    teardownPipeline();

    sessionGen += 1;
    const gen = sessionGen;
    active = true;
    stationSlug = slug;
    sid = '';
    epochId = '';
    clockSynced = false;
    resyncing = false;
    minRttMs = 0;
    lastRttMs = 0;
    clockJitterMs = 0;
    highRttStreak = 0;
    anchorWindow = [];
    hasFilteredAnchor = false;
    activeAnchorPerfMs = 0;
    activeHwLatencyMs = 0;
    activeLatencySource = 'fallback';
    lastPropLatMs = 0;
    latencyStepStreak = 0;
    audioCtx = prep.context;

    telemetry = {
      state: 'joining',
      pllErrMs: 0,
      resamplePpm: 0,
      bufferHeadroomMs: 0,
      underruns: 0,
      resyncs: 0,
      playoutMonoMs: 0,
      rttMs: 0,
      rttMinMs: 0,
      clockJitterMs: 0,
      hwLatencyMs: 0,
      latencySource: 'fallback',
      lastSeq: 0,
      segmentsDecoded: 0,
      decodeErrors: 0,
    };

    emitState('joining', `joining ${slug}...`);
    acquireWakeLock();
    startAudioContextMonitoring(audioCtx, gen);

    return (async () => {
      const initAbort = new AbortController();
      fetchAbort = initAbort;

      try {
        // 2. Run Worklet addModule, Worker WASM init, initial NTP burst,
        //    output-timestamp anchor calibration & POST /join ALL concurrently!
        const channel = new MessageChannel();
        const nextWorker = new Worker(WORKER_URL, { type: 'module' });
        worker = nextWorker;

        const workerReadyPromise = new Promise((resolve, reject) => {
          const onMsg = (ev) => {
            const m = ev.data;
            if (!m || typeof m !== 'object') return;
            if (m.type === 'ready' && (Number(m.gen) || 0) === gen) {
              resolve();
            } else if (m.type === 'error' && m.fatal) {
              reject(new Error(m.message || 'Opus WASM worker failed to initialize'));
            } else if (m.type === 'decoded' && (Number(m.gen) || 0) === gen) {
              telemetry.segmentsDecoded += 1;
              if (m.decodeErrors) telemetry.decodeErrors += m.decodeErrors;
            } else if (m.type === 'decode-error') {
              telemetry.decodeErrors += 1;
            }
          };
          nextWorker.onmessage = onMsg;
          nextWorker.onerror = (ev) => {
            reject(new Error((ev && ev.message) || 'Party Opus worker error'));
          };
        });

        nextWorker.postMessage({ type: 'init', gen, workletPort: channel.port1 }, [channel.port1]);

        const workletReadyPromise = ensureWorkletModule(audioCtx);
        const ntpPromise = initialClockSync(gen, initAbort.signal);
        const anchorCalibPromise = calibrateAudioAnchor(gen, initAbort.signal, {
          sampleCount: ANCHOR_CALIB_SAMPLES,
          waitForWarmup: true,
        });
        const joinPromise = apiJoin(slug, prevSid, initAbort.signal);

        const [, , ntpOk, , joinData] = await Promise.all([
          workerReadyPromise,
          workletReadyPromise,
          ntpPromise,
          anchorCalibPromise,
          joinPromise,
        ]);

        if (!active || gen !== sessionGen) {
          if (joinData && joinData.sid) apiLeaveKeepalive(joinData.sid);
          return false;
        }

        if (!ntpOk) {
          throw new Error('Clock synchronization failed');
        }

        applyJoinMetadata(joinData);

        // 3. Create AudioWorkletNode and attach to master GainNode + parallel analysisFilterNode
        const node = new AudioWorkletNode(audioCtx, 'party-playout-processor', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          processorOptions: {
            gen,
            targetDelayMs,
            userCalibMs,
            beepEnabled,
          },
        });
        workletNode = node;

        bindWorkletTelemetry(node, gen);

        // Transfer worker <-> worklet direct zero-copy MessagePort
        node.port.postMessage({ type: 'attach-worker-port', port: channel.port2 }, [channel.port2]);

        // Connect into audio.js master gain + parallel analysis branch (Butterchurn + GPU ASCII)
        audio.attachPartyWorkletNode(node);

        // Push initial median-calibrated paired clock anchor for immediate fast-lock placement
        pushClockAnchor({ snap: true, sampleNew: !hasFilteredAnchor });
        startPeriodicTimers(gen);

        emitState('buffering');

        // 4. Kick off resilient segment fetch loop
        runSegmentFetchLoop(gen, initAbort.signal);
        return true;
      } catch (err) {
        if (!active || gen !== sessionGen || (err && err.name === 'AbortError')) {
          return false;
        }
        const msg = err && err.message ? err.message : 'Failed to enter Party Mode';
        fallbackToNormalAudio(msg);
        return false;
      }
    })();
  }

  async function switchStation(nextSlug) {
    if (!active || !nextSlug) return false;
    if (nextSlug === stationSlug && sid) return true;

    const prevSid = sid;
    abortControllerSafe(fetchAbort);

    sessionGen += 1;
    const gen = sessionGen;
    stationSlug = nextSlug;
    sid = '';
    forceDiscontinuity = true;

    telemetry.state = 'buffering';
    telemetry.underruns = 0;
    telemetry.resyncs = 0;
    telemetry.lastSeq = 0;
    resetPipelineBuffers(gen);

    // Ensure AudioContext stays running on user click
    if (audioCtx && audioCtx.state !== 'running' && audioCtx.state !== 'closed') {
      audioCtx.resume().catch(() => {});
    }

    emitState('joining', `switching to ${nextSlug}...`);

    const switchAbort = new AbortController();
    fetchAbort = switchAbort;

    try {
      const joinData = await apiJoin(nextSlug, prevSid, switchAbort.signal);
      if (!active || gen !== sessionGen) {
        if (joinData && joinData.sid) apiLeaveKeepalive(joinData.sid);
        return false;
      }

      applyJoinMetadata(joinData);
      pushClockAnchor({ snap: true, sampleNew: true });
      emitState('buffering');

      if (workletNode) {
        bindWorkletTelemetry(workletNode, gen);
      }

      if (worker) {
        worker.onmessage = (ev) => {
          const m = ev.data;
          if (!m || typeof m !== 'object') return;
          if (m.type === 'decoded' && (Number(m.gen) || 0) === gen) {
            telemetry.segmentsDecoded += 1;
            if (m.decodeErrors) telemetry.decodeErrors += m.decodeErrors;
          } else if (m.type === 'decode-error') {
            telemetry.decodeErrors += 1;
          }
        };
      }

      startPeriodicTimers(gen);
      runSegmentFetchLoop(gen, switchAbort.signal);
      return true;
    } catch (err) {
      if (!active || gen !== sessionGen || (err && err.name === 'AbortError')) {
        return false;
      }
      fallbackToNormalAudio(err && err.message ? err.message : 'Station switch failed');
      return false;
    }
  }

  function leave({ resumeNormal = true, withWebAudio = false, detachForTouch = false } = {}) {
    const wasActive = active;
    const leavingSid = sid;

    active = false;
    beepEnabled = false;
    sessionGen += 1;
    sid = '';
    stationSlug = '';
    clockSynced = false;
    resyncing = false;
    anchorWindow = [];
    hasFilteredAnchor = false;
    activeHwLatencyMs = 0;

    abortAsyncWork();
    clearTimers();
    releaseWakeLock();
    teardownPipeline();

    if (leavingSid) {
      apiLeaveKeepalive(leavingSid);
    }

    audio.exitPartyMode({
      resumeNormal,
      withWebAudio,
      detachForTouch,
    });

    telemetry.state = 'idle';
    telemetry.pllErrMs = 0;
    telemetry.resamplePpm = 0;
    telemetry.bufferHeadroomMs = 0;

    if (wasActive) {
      emitState('idle');
    }
    emitTelemetry();
  }

  // --- Wall / Playout Time Getters for Visualizer & Trackbar ---

  function getServerWallMs() {
    if (!active || !clockSynced) return null;
    return performance.now() + serverWallOffsetMs;
  }

  function getPlayoutWallMs() {
    if (!active || !clockSynced) return null;
    const wallMinusMono = serverWallOffsetMs - serverMonoOffsetMs;
    if (telemetry.playoutMonoMs > 0) {
      return telemetry.playoutMonoMs + wallMinusMono;
    }
    return performance.now() + serverWallOffsetMs - targetDelayMs;
  }

  // --- Automatic Re-Sync Listeners (Tab, Network, Audio Hardware) ---

  document.addEventListener('visibilitychange', () => {
    if (!active) return;
    if (!document.hidden) {
      acquireWakeLock();
      const gen = sessionGen;
      if (audioCtx && (audioCtx.state === 'interrupted' || audioCtx.state === 'suspended')) {
        // Attempt silent automatic resume, plus arm one-shot document gesture listener if OS blocks it
        armGestureResume(gen);
        audio.resumePartyAudioSync();
      }
      triggerFastClockReburst(gen, 'visibility', { recalibrateAnchor: true });
    }
  });

  window.addEventListener('online', () => {
    if (!active) return;
    triggerFastClockReburst(sessionGen, 'online', { recalibrateAnchor: false });
  });

  try {
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (conn && typeof conn.addEventListener === 'function') {
      conn.addEventListener('change', () => {
        if (!active) return;
        triggerFastClockReburst(sessionGen, 'network-change', { recalibrateAnchor: false });
      });
    }
  } catch (_) {
    // Ignore unsupported Network Information API
  }

  try {
    if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
      navigator.mediaDevices.addEventListener('devicechange', () => {
        if (!active) return;
        const gen = sessionGen;
        if (deviceChangeTimer !== null) {
          window.clearTimeout(deviceChangeTimer);
        }
        deviceChangeTimer = window.setTimeout(() => {
          deviceChangeTimer = null;
          if (active && gen === sessionGen) {
            recalibrateAudioAnchor(gen, { snap: true });
          }
        }, DEVICE_CHANGE_DEBOUNCE_MS);
      });
    }
  } catch (_) {
    // Ignore unsupported mediaDevices.devicechange
  }

  window.addEventListener('pagehide', () => {
    if (active && sid) {
      apiLeaveKeepalive(sid);
    }
    releaseWakeLock();
  });

  return {
    enter,
    switchStation,
    leave,
    isActive: () => active,
    getStatus: () => status,
    getStation: () => stationSlug,
    getSessionId: () => sid,
    getEpochId: () => epochId,
    getUserCalibMs: () => userCalibMs,
    setUserCalibMs,
    isBeepEnabled: () => beepEnabled,
    setBeepEnabled,
    toggleBeep: () => setBeepEnabled(!beepEnabled),
    getServerWallMs,
    getPlayoutWallMs,
    getTelemetry: () => ({ ...telemetry }),
    getStateSnapshot: buildStateSnapshot,
  };
}
