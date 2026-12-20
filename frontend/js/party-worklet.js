/* party-worklet.js — Real-time AudioWorkletProcessor: pre-allocated stereo ring buffer,
 * paired clock anchors, 3-regime PI PLL, 4-point Catmull-Rom/Hermite resampler & 15ms equal-power crossfade.
 * Zero allocations inside process(). */

const SOURCE_SAMPLE_RATE = 48000;
const SAMPLES_PER_MS = SOURCE_SAMPLE_RATE / 1000; // 48.0
const RING_SAMPLES = 384000; // 8.0 seconds @ 48 kHz per channel
const MAX_SEG_ANCHORS = 64; // Circular table of segment (startPos, captureMonoMs, endPos) entries

// 3-regime PI PLL constants
const DEADBAND_MS = 1.5;
const HARD_RESYNC_MS = 80.0;
const MAX_RATIO_ADJ = 0.004; // ±0.4% (±4000 ppm)
const PI_KP = 0.00032; // Proportional gain per ms outside deadband (fast convergence within ±0.4% cap)
const PI_KI = 0.000025; // Integral gain per ms*sec
const PI_INT_LIMIT = 0.002; // ±2000 ppm integral cap

// Crossfade & startup/underrun smoothing
const XFADE_SEC = 0.015; // 15 ms equal-power crossfade on hard jump / discontinuity
const FADE_EDGE_SEC = 0.010; // 10 ms fade-in / fade-out on start / underrun
const STARTUP_MIN_HEADROOM_MS = 120.0; // Minimum headroom for fast-lock initial placement (0 startup underruns)
const UNDERRUN_RECOVER_MS = 150.0; // Minimum headroom before resuming after underrun
const HALF_PI = Math.PI * 0.5;
const TWO_PI = Math.PI * 2.0;

// Local synchronized calibration [ BEEP ] constants (0 network traffic)
const BEEP_PERIOD_MS = 1000.0; // 1 Hz exact shared server timeline click
const BEEP_DURATION_SEC = 0.018; // Crisp 18 ms percussive click
const BEEP_DUCK_GAIN = 0.22; // Auto-duck music to -13 dB while [ BEEP ] is ON
const BEEP_AMP = 0.58;

function hermite4(y0, y1, y2, y3, t) {
  const c0 = y1;
  const c1 = 0.5 * (y2 - y0);
  const c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
  const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
  return ((c3 * t + c2) * t + c1) * t + c0;
}

class PartyPlayoutProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();

    const procOpts = (options && options.processorOptions) || {};
    this.gen = Number(procOpts.gen) || 0;
    this.targetDelayMs = Number(procOpts.targetDelayMs) > 0 ? Number(procOpts.targetDelayMs) : 2500;
    this.userCalibMs = Number.isFinite(Number(procOpts.userCalibMs))
      ? Math.max(-500, Math.min(500, Number(procOpts.userCalibMs)))
      : 0;
    this.beepEnabled = Boolean(procOpts.beepEnabled);
    this.duckGain = this.beepEnabled ? BEEP_DUCK_GAIN : 1.0;
    this.duckSmoothAlpha = 1 - Math.exp(-1 / Math.max(1, sampleRate * 0.035));
    this.beepTotalSamples = Math.max(32, Math.round(BEEP_DURATION_SEC * sampleRate));
    this.beepAttackSamples = Math.max(4, Math.round(0.0015 * sampleRate));
    this.beepDecayTau = Math.max(8, sampleRate * 0.0045);
    this.beepSamplePos = -1;
    this.lastBeepSlot = -1;

    // Pre-allocated stereo ring buffer (~8s @ 48 kHz = 384,000 samples/ch, 0 GC in process())
    this.ringL = new Float32Array(RING_SAMPLES);
    this.ringR = new Float32Array(RING_SAMPLES);
    this.writePos = 0;
    this.validStartPos = 0;
    this.readPos = 0;

    // Pre-allocated segment timeline table (maps ring sample positions <-> exact server captureMonoMs)
    this.segStartPos = new Float64Array(MAX_SEG_ANCHORS);
    this.segEndPos = new Float64Array(MAX_SEG_ANCHORS);
    this.segCaptureMs = new Float64Array(MAX_SEG_ANCHORS);
    this.segDiscont = new Uint8Array(MAX_SEG_ANCHORS);
    this.segHead = 0; // next write slot
    this.segCount = 0;

    // Paired clock anchor (serverMonoMs at AudioContext time = contextTime * 1000 + anchorOffsetMs)
    this.hasClockAnchor = false;
    this.anchorOffsetMs = 0;

    // Playout state
    this.baseRatio = SOURCE_SAMPLE_RATE / sampleRate;
    this.started = false;
    this.inUnderrun = false;
    this.active = true;
    this.piIntegral = 0;
    this.lastReadSegIdx = -1;

    // Equal-power crossfade state (0 allocations)
    this.xfadeTotal = Math.max(16, Math.round(XFADE_SEC * sampleRate));
    this.xfadeRemaining = 0;
    this.xfadeOldPos = 0;

    // Soft edge ramp (fade-in on start/resume, fade-out on underrun)
    this.edgeRampTotal = Math.max(16, Math.round(FADE_EDGE_SEC * sampleRate));
    this.fadeInRemaining = 0;
    this.lastOutL = 0;
    this.lastOutR = 0;

    // Telemetry state (~4 Hz)
    this.telemetryInterval = Math.max(128, Math.round(sampleRate * 0.25));
    this.telemetryAccum = 0;
    this.lastErrMs = 0;
    this.lastResamplePpm = 0;
    this.lastHeadroomMs = 0;
    this.lastPlayoutMonoMs = 0;
    this.underruns = 0;
    this.resyncs = 0;
    this.framesProcessed = 0;
    this.workerPort = null;

    this.port.onmessage = (ev) => this.handleControlMessage(ev.data);
  }

  wrapIndex(intPos) {
    const m = intPos % RING_SAMPLES;
    return m < 0 ? m + RING_SAMPLES : m;
  }

  resetBufferState(nextGen) {
    if (typeof nextGen === 'number' && Number.isFinite(nextGen)) {
      this.gen = nextGen;
    }
    this.writePos = 0;
    this.validStartPos = 0;
    this.readPos = 0;
    this.segHead = 0;
    this.segCount = 0;
    this.started = false;
    this.inUnderrun = false;
    this.piIntegral = 0;
    this.lastReadSegIdx = -1;
    this.xfadeRemaining = 0;
    this.xfadeOldPos = 0;
    this.fadeInRemaining = 0;
    this.lastErrMs = 0;
    this.lastResamplePpm = 0;
    this.lastHeadroomMs = 0;
    this.lastPlayoutMonoMs = 0;
    this.underruns = 0;
    this.resyncs = 0;
    this.framesProcessed = 0;
  }

  handleControlMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'attach-worker-port' && msg.port) {
      if (this.workerPort) {
        try {
          this.workerPort.close();
        } catch (_) {
          // Ignore
        }
      }
      this.workerPort = msg.port;
      this.workerPort.onmessage = (ev) => this.handlePcmMessage(ev.data);
      return;
    }

    if (msg.type === 'clock-anchor') {
      const ctxTime = Number(msg.contextTime);
      const srvMonoMs = Number(msg.serverMonoMs);
      if (Number.isFinite(ctxTime) && Number.isFinite(srvMonoMs)) {
        const incomingOffset = srvMonoMs - ctxTime * 1000;
        if (!this.hasClockAnchor || !this.started || msg.snap) {
          this.anchorOffsetMs = incomingOffset;
          this.hasClockAnchor = true;
        } else {
          const delta = incomingOffset - this.anchorOffsetMs;
          if (delta > 250 || delta < -250) {
            this.anchorOffsetMs = incomingOffset;
          } else {
            // Anchor is already rolling trimmed-mean filtered on main thread; track genuine drift smoothly
            this.anchorOffsetMs += 0.25 * delta;
          }
        }
      }
      if (typeof msg.targetDelayMs === 'number' && msg.targetDelayMs > 0) {
        this.targetDelayMs = msg.targetDelayMs;
      }
      if (typeof msg.userCalibMs === 'number' && Number.isFinite(msg.userCalibMs)) {
        this.userCalibMs = Math.max(-500, Math.min(500, msg.userCalibMs));
      }
      return;
    }

    if (msg.type === 'set-calib') {
      if (typeof msg.userCalibMs === 'number' && Number.isFinite(msg.userCalibMs)) {
        this.userCalibMs = Math.max(-500, Math.min(500, msg.userCalibMs));
      }
      return;
    }

    if (msg.type === 'set-beep') {
      this.beepEnabled = Boolean(msg.enabled);
      if (!this.beepEnabled) {
        this.beepSamplePos = -1;
        this.lastBeepSlot = -1;
      }
      return;
    }

    if (msg.type === 'reset') {
      this.resetBufferState(Number(msg.gen));
      if (typeof msg.targetDelayMs === 'number' && msg.targetDelayMs > 0) {
        this.targetDelayMs = msg.targetDelayMs;
      }
      // Always preserve userCalibMs across station switches & reconnects!
      if (typeof msg.userCalibMs === 'number' && Number.isFinite(msg.userCalibMs)) {
        this.userCalibMs = Math.max(-500, Math.min(500, msg.userCalibMs));
      }
      if (msg.resetClock) {
        this.hasClockAnchor = false;
      }
      return;
    }

    if (msg.type === 'stop') {
      this.active = false;
      this.resetBufferState(this.gen + 1);
      if (this.workerPort) {
        try {
          this.workerPort.close();
        } catch (_) {
          // Ignore
        }
        this.workerPort = null;
      }
    }
  }

  handlePcmMessage(msg) {
    if (!this.active || !msg || msg.type !== 'pcm') return;
    if ((Number(msg.gen) || 0) !== this.gen) return;

    const n = Number(msg.samplesDecoded) || 0;
    if (n <= 0 || n >= RING_SAMPLES - 32) return;
    if (!(msg.left instanceof ArrayBuffer) || !(msg.right instanceof ArrayBuffer)) return;

    const left = new Float32Array(msg.left);
    const right = new Float32Array(msg.right);
    const count = Math.min(n, left.length, right.length);
    if (count <= 0) return;

    const startPos = this.writePos;
    let wIdx = this.wrapIndex(startPos);
    const firstChunk = Math.min(count, RING_SAMPLES - wIdx);
    this.ringL.set(left.subarray(0, firstChunk), wIdx);
    this.ringR.set(right.subarray(0, firstChunk), wIdx);
    if (count > firstChunk) {
      this.ringL.set(left.subarray(firstChunk, count), 0);
      this.ringR.set(right.subarray(firstChunk, count), 0);
    }

    this.writePos = startPos + count;
    const minValid = this.writePos - (RING_SAMPLES - 16);
    if (minValid > this.validStartPos) {
      this.validStartPos = minValid;
    }

    // Record segment timeline anchor in circular table
    const slot = this.segHead;
    this.segStartPos[slot] = startPos;
    this.segEndPos[slot] = this.writePos;
    this.segCaptureMs[slot] = Number(msg.captureMonoMs) || 0;
    this.segDiscont[slot] = msg.discontinuity ? 1 : 0;
    this.segHead = (slot + 1) % MAX_SEG_ANCHORS;
    if (this.segCount < MAX_SEG_ANCHORS) {
      this.segCount += 1;
    }
  }

  // Returns index in circular segment table covering pos, or -1 if none
  findSegmentForPos(pos) {
    const count = this.segCount;
    if (count === 0) return -1;
    for (let k = 1; k <= count; k++) {
      let idx = this.segHead - k;
      if (idx < 0) idx += MAX_SEG_ANCHORS;
      if (this.segEndPos[idx] <= this.validStartPos) break;
      if (pos >= this.segStartPos[idx] && pos <= this.segEndPos[idx]) {
        return idx;
      }
    }
    return -1;
  }

  // Maps a ring sample position to its exact server captureMonoMs
  getCaptureMsAt(pos) {
    const idx = this.findSegmentForPos(pos);
    if (idx === -1) return NaN;
    return this.segCaptureMs[idx] + (pos - this.segStartPos[idx]) / SAMPLES_PER_MS;
  }

  // Finds the exact ring sample position matching desiredCaptureMs.
  // Returns { pos, status }: status 0 = found, -1 = desired is older than oldest buffered sample, 1 = desired is newer than newest
  findPosForCaptureMs(desiredMs) {
    const count = this.segCount;
    if (count === 0) return -1;

    let oldestValidIdx = -1;
    let newestValidIdx = -1;

    for (let k = 1; k <= count; k++) {
      let idx = this.segHead - k;
      if (idx < 0) idx += MAX_SEG_ANCHORS;
      const segEnd = this.segEndPos[idx];
      if (segEnd <= this.validStartPos + 4) break;

      if (newestValidIdx === -1) newestValidIdx = idx;
      oldestValidIdx = idx;

      const segStart = this.segStartPos[idx];
      const clampedStart = segStart < this.validStartPos + 2 ? this.validStartPos + 2 : segStart;
      const clampedEnd = segEnd > this.writePos - 4 ? this.writePos - 4 : segEnd;
      if (clampedEnd <= clampedStart) continue;

      const startMs = this.segCaptureMs[idx] + (clampedStart - segStart) / SAMPLES_PER_MS;
      const endMs = this.segCaptureMs[idx] + (clampedEnd - segStart) / SAMPLES_PER_MS;
      if (desiredMs >= startMs && desiredMs <= endMs) {
        return clampedStart + (desiredMs - startMs) * SAMPLES_PER_MS;
      }
    }

    // Handle tiny ±2 ms rounding gaps between adjacent segment anchors
    if (newestValidIdx !== -1 && oldestValidIdx !== -1) {
      const oldestStart = Math.max(this.segStartPos[oldestValidIdx], this.validStartPos + 2);
      const oldestMs = this.segCaptureMs[oldestValidIdx] + (oldestStart - this.segStartPos[oldestValidIdx]) / SAMPLES_PER_MS;
      const newestEnd = Math.min(this.segEndPos[newestValidIdx], this.writePos - 4);
      const newestMs = this.segCaptureMs[newestValidIdx] + (newestEnd - this.segStartPos[newestValidIdx]) / SAMPLES_PER_MS;

      if (desiredMs < oldestMs) {
        return -2; // Desired time is before our oldest available sample (still waiting for pre-roll)
      }
      if (desiredMs > newestMs) {
        return -3; // Desired time is ahead of latest buffered sample (buffer dry / lagging fetch)
      }

      // Desired time fell inside a tiny gap between two segments — snap to nearest segment boundary after desiredMs
      let bestPos = -1;
      for (let k = 1; k <= count; k++) {
        let idx = this.segHead - k;
        if (idx < 0) idx += MAX_SEG_ANCHORS;
        if (this.segEndPos[idx] <= this.validStartPos + 4) break;
        const clampedStart = Math.max(this.segStartPos[idx], this.validStartPos + 2);
        const startMs = this.segCaptureMs[idx] + (clampedStart - this.segStartPos[idx]) / SAMPLES_PER_MS;
        if (startMs >= desiredMs) {
          bestPos = clampedStart;
        }
      }
      return bestPos;
    }

    return -1;
  }

  sampleHermiteL(pos) {
    const i1 = Math.floor(pos);
    const frac = pos - i1;
    const i0 = this.wrapIndex(i1 - 1);
    const i1w = this.wrapIndex(i1);
    const i2 = this.wrapIndex(i1 + 1);
    const i3 = this.wrapIndex(i1 + 2);
    return hermite4(this.ringL[i0], this.ringL[i1w], this.ringL[i2], this.ringL[i3], frac);
  }

  sampleHermiteR(pos) {
    const i1 = Math.floor(pos);
    const frac = pos - i1;
    const i0 = this.wrapIndex(i1 - 1);
    const i1w = this.wrapIndex(i1);
    const i2 = this.wrapIndex(i1 + 1);
    const i3 = this.wrapIndex(i1 + 2);
    return hermite4(this.ringR[i0], this.ringR[i1w], this.ringR[i2], this.ringR[i3], frac);
  }

  emitTelemetry(frameCount) {
    this.telemetryAccum += frameCount;
    if (this.telemetryAccum < this.telemetryInterval) return;
    this.telemetryAccum = 0;

    let playState = 'buffering';
    if (this.started) {
      playState = this.inUnderrun ? 'underrun' : 'playing';
    }

    this.port.postMessage({
      type: 'telemetry',
      gen: this.gen,
      state: playState,
      pllErrMs: this.lastErrMs,
      resamplePpm: this.lastResamplePpm,
      bufferHeadroomMs: this.lastHeadroomMs,
      underruns: this.underruns,
      resyncs: this.resyncs,
      playoutMonoMs: this.lastPlayoutMonoMs,
      framesProcessed: this.framesProcessed,
    });
  }

  renderSilenceFade(outL, outR, n) {
    // Decay any residual last sample to zero within 1 quantum so underrun/stop never clicks
    if (this.lastOutL === 0 && this.lastOutR === 0) {
      outL.fill(0);
      outR.fill(0);
      return;
    }
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      const g = 1 - (i + 1) * invN;
      outL[i] = this.lastOutL * g;
      outR[i] = this.lastOutR * g;
    }
    this.lastOutL = 0;
    this.lastOutR = 0;
  }

  process(_inputs, outputs) {
    if (!this.active) return false;

    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const n = outL.length;

    if (!this.hasClockAnchor || this.segCount === 0 || this.writePos - this.validStartPos < 64) {
      this.lastHeadroomMs = 0;
      this.lastErrMs = 0;
      this.lastResamplePpm = 0;
      this.renderSilenceFade(outL, outR || outL, n);
      this.emitTelemetry(n);
      return true;
    }

    const speakerServerMonoMs = currentTime * 1000 + this.anchorOffsetMs + this.userCalibMs;
    const desiredCaptureMs = speakerServerMonoMs - this.targetDelayMs;

    // Initial fast-lock placement or underrun recovery: place read head directly at exact fractional target sample
    if (!this.started || this.inUnderrun) {
      const targetPos = this.findPosForCaptureMs(desiredCaptureMs);
      if (targetPos >= 0) {
        const headroomMs = (this.writePos - targetPos) / SAMPLES_PER_MS;
        const minRequiredMs = this.inUnderrun ? UNDERRUN_RECOVER_MS : STARTUP_MIN_HEADROOM_MS;
        if (headroomMs >= minRequiredMs) {
          this.readPos = targetPos;
          this.started = true;
          this.inUnderrun = false;
          this.piIntegral = 0;
          this.xfadeRemaining = 0;
          this.fadeInRemaining = this.edgeRampTotal;
          this.lastReadSegIdx = this.findSegmentForPos(this.readPos);
        } else {
          this.lastHeadroomMs = headroomMs > 0 ? headroomMs : 0;
          this.lastErrMs = 0;
          this.lastResamplePpm = 0;
          this.renderSilenceFade(outL, outR || outL, n);
          this.emitTelemetry(n);
          return true;
        }
      } else {
        // Still waiting for cold-start pre-roll (targetPos === -2) or catch-up fetch (targetPos === -3)
        this.lastHeadroomMs = Math.max(0, (this.writePos - this.validStartPos) / SAMPLES_PER_MS);
        this.lastErrMs = 0;
        this.lastResamplePpm = 0;
        this.renderSilenceFade(outL, outR || outL, n);
        this.emitTelemetry(n);
        return true;
      }
    }

    // Check if ring buffer overtook our read cursor or ran dry
    const availableSamples = this.writePos - this.readPos;
    const neededSamples = n * this.baseRatio * (1 + MAX_RATIO_ADJ) + 4;
    if (availableSamples < neededSamples) {
      if (!this.inUnderrun) {
        this.underruns += 1;
        this.inUnderrun = true;
      }
      this.lastHeadroomMs = Math.max(0, availableSamples / SAMPLES_PER_MS);
      this.lastResamplePpm = 0;
      this.renderSilenceFade(outL, outR || outL, n);
      this.emitTelemetry(n);
      return true;
    }

    // Detect crossing into a discontinuity segment or overwritten validStartPos
    const curSegIdx = this.findSegmentForPos(this.readPos);
    const crossedDiscontinuity =
      curSegIdx !== -1 &&
      curSegIdx !== this.lastReadSegIdx &&
      this.lastReadSegIdx !== -1 &&
      this.segDiscont[curSegIdx] === 1;
    const cursorStale = this.readPos < this.validStartPos + 2;

    const actualCaptureMs = this.getCaptureMsAt(this.readPos);
    const errMs = Number.isFinite(actualCaptureMs) ? desiredCaptureMs - actualCaptureMs : HARD_RESYNC_MS + 1;

    let ratio = this.baseRatio;
    let adj = 0;

    // 3-Regime PI PLL
    if (cursorStale || crossedDiscontinuity || errMs > HARD_RESYNC_MS || errMs < -HARD_RESYNC_MS) {
      // Regime 3: Hard jump with 15 ms equal-power crossfade
      const targetPos = this.findPosForCaptureMs(desiredCaptureMs);
      if (targetPos >= 0 && this.writePos - targetPos > neededSamples) {
        this.xfadeOldPos = this.readPos;
        this.xfadeRemaining = this.xfadeTotal;
        this.readPos = targetPos;
        this.piIntegral = 0;
        this.resyncs += 1;
        this.lastReadSegIdx = this.findSegmentForPos(this.readPos);
        this.lastErrMs = 0;
        this.lastResamplePpm = 0;
      } else if (targetPos === -2) {
        // Desired playout time is before our oldest sample (e.g. stream restarted ahead) — wait cleanly
        this.inUnderrun = true;
        this.lastHeadroomMs = Math.max(0, (this.writePos - this.validStartPos) / SAMPLES_PER_MS);
        this.renderSilenceFade(outL, outR || outL, n);
        this.emitTelemetry(n);
        return true;
      } else {
        // Target not yet buffered — clamp speed towards target until catch-up arrives
        adj = errMs > 0 ? MAX_RATIO_ADJ : -MAX_RATIO_ADJ;
        ratio = this.baseRatio * (1 + adj);
        this.lastErrMs = errMs;
        this.lastResamplePpm = Math.round(adj * 1e6);
      }
    } else if (errMs > DEADBAND_MS || errMs < -DEADBAND_MS) {
      // Regime 2: Soft PI resampling clamped to ±0.4%
      const dtSec = n / sampleRate;
      const effErr = errMs > 0 ? errMs - DEADBAND_MS : errMs + DEADBAND_MS;
      this.piIntegral += effErr * PI_KI * dtSec;
      if (this.piIntegral > PI_INT_LIMIT) this.piIntegral = PI_INT_LIMIT;
      else if (this.piIntegral < -PI_INT_LIMIT) this.piIntegral = -PI_INT_LIMIT;

      adj = effErr * PI_KP + this.piIntegral;
      if (adj > MAX_RATIO_ADJ) adj = MAX_RATIO_ADJ;
      else if (adj < -MAX_RATIO_ADJ) adj = -MAX_RATIO_ADJ;

      ratio = this.baseRatio * (1 + adj);
      this.lastErrMs = errMs;
      this.lastResamplePpm = Math.round(adj * 1e6);
    } else {
      // Regime 1: Deadband (|errMs| < 1.5 ms) — pure baseRatio, 0 pitch shift
      this.piIntegral *= 0.985;
      ratio = this.baseRatio;
      this.lastErrMs = errMs;
      this.lastResamplePpm = 0;
    }

    if (curSegIdx !== -1 && this.xfadeRemaining === 0) {
      this.lastReadSegIdx = curSegIdx;
    }

    // Render 128 output frames using 4-point Catmull-Rom / Hermite interpolation
    // + smooth auto-ducking & local shared-timeline [ BEEP ] synthesis (0 allocations)
    let pos = this.readPos;
    let oldPos = this.xfadeOldPos;
    let xRem = this.xfadeRemaining;
    const xTotal = this.xfadeTotal;
    let fiRem = this.fadeInRemaining;
    const fiTotal = this.edgeRampTotal;
    const oldMin = this.validStartPos + 1;
    const oldMax = this.writePos - 3;

    const msPerSample = 1000.0 / sampleRate;
    const targetDuck = this.beepEnabled ? BEEP_DUCK_GAIN : 1.0;
    const duckAlpha = this.duckSmoothAlpha;
    let duck = this.duckGain;
    const beepOn = this.beepEnabled;
    let beepPos = this.beepSamplePos;
    let lastSlot = this.lastBeepSlot;
    const beepTotal = this.beepTotalSamples;
    const beepAtk = this.beepAttackSamples;
    const beepTau = this.beepDecayTau;
    let triggeredPulse = false;

    for (let i = 0; i < n; i++) {
      let sL = this.sampleHermiteL(pos);
      let sR = outR ? this.sampleHermiteR(pos) : sL;

      if (xRem > 0) {
        const progress = 1 - xRem / xTotal;
        const angle = progress * HALF_PI;
        const newGain = Math.sin(angle);
        const oldGain = Math.cos(angle);
        let oL = 0;
        let oR = 0;
        if (oldPos >= oldMin && oldPos <= oldMax) {
          oL = this.sampleHermiteL(oldPos);
          oR = outR ? this.sampleHermiteR(oldPos) : oL;
        }
        sL = oL * oldGain + sL * newGain;
        sR = oR * oldGain + sR * newGain;
        oldPos += this.baseRatio;
        xRem -= 1;
      }

      if (fiRem > 0) {
        const fg = 1 - fiRem / fiTotal;
        sL *= fg;
        sR *= fg;
        fiRem -= 1;
      }

      // Smoothly duck music when local sync [ BEEP ] is active
      duck += (targetDuck - duck) * duckAlpha;
      sL *= duck;
      sR *= duck;

      if (beepOn) {
        const sampleTimelineMs = speakerServerMonoMs + i * msPerSample;
        const slot = Math.floor(sampleTimelineMs / BEEP_PERIOD_MS);
        if (lastSlot >= 0 && slot > lastSlot) {
          beepPos = 0;
          triggeredPulse = true;
        }
        lastSlot = slot;
        if (beepPos >= 0 && beepPos < beepTotal) {
          const attack = beepPos < beepAtk ? (beepPos + 1) / beepAtk : 1.0;
          const env = attack * Math.exp(-beepPos / beepTau);
          const tSec = beepPos / sampleRate;
          const click = BEEP_AMP * env * (0.72 * Math.sin(TWO_PI * 1400 * tSec) + 0.28 * Math.sin(TWO_PI * 2800 * tSec));
          sL += click;
          sR += click;
          beepPos += 1;
          if (beepPos >= beepTotal) {
            beepPos = -1;
          }
        }
      }

      outL[i] = sL;
      if (outR) outR[i] = sR;
      pos += ratio;
    }

    this.readPos = pos;
    this.xfadeOldPos = oldPos;
    this.xfadeRemaining = xRem;
    this.fadeInRemaining = fiRem;
    this.duckGain = duck;
    this.beepSamplePos = beepPos;
    this.lastBeepSlot = lastSlot;
    if (triggeredPulse) {
      this.port.postMessage({ type: 'beep-pulse', gen: this.gen });
    }
    this.lastOutL = outL[n - 1];
    this.lastOutR = outR ? outR[n - 1] : this.lastOutL;
    this.framesProcessed += n;
    this.lastHeadroomMs = Math.max(0, (this.writePos - this.readPos) / SAMPLES_PER_MS);
    const curPlayoutMs = this.getCaptureMsAt(this.readPos);
    if (Number.isFinite(curPlayoutMs)) {
      this.lastPlayoutMonoMs = curPlayoutMs;
    }

    this.emitTelemetry(n);
    return true;
  }
}

registerProcessor('party-playout-processor', PartyPlayoutProcessor);
