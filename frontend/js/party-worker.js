/* party-worker.js — Same-origin ES Module Worker: unthrottled background segment fetch loop,
 * MGP1 wire parser + vendored WASM Opus decoder -> direct zero-copy MessagePort to AudioWorklet */

import { OpusDecoder } from '../vendor/opus-decoder.min.js';

const WIRE_HEADER_SIZE = 32;
const MAGIC_0 = 0x4d; // 'M'
const MAGIC_1 = 0x47; // 'G'
const MAGIC_2 = 0x50; // 'P'
const MAGIC_3 = 0x31; // '1'
const FLAG_DISCONTINUITY = 1 << 0;
const MAX_PACKETS_PER_SEGMENT = 250;
const MAX_OPUS_FRAME_BYTES = 7680; // OpusDecoder internal input buffer cap (3840 * 2 ch)

let decoder = null;
let workletPort = null;
let currentGen = 0;
let lastSeq = 0;
let closed = false;

// Unthrottled Worker-owned segment fetch loop state (completely independent of main-thread rAF / visibility throttling)
let fetchAbort = null;
let fetchLoopToken = 0;

// Explicit FIFO queue guarantees strict ordering around async decoder.ready / decoder.reset()
const queue = [];
let draining = false;

function readUint64LE(view, offset) {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  return hi * 4294967296 + lo;
}

function computeStartSeq(headSeq, delayMs, segmentMs) {
  const h = Number(headSeq) || 1;
  const lookback = Math.ceil((Number(delayMs) || 2500) / Math.max(100, Number(segmentMs) || 500)) + 1;
  return Math.max(1, h - lookback);
}

function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve(false);
      return;
    }
    const timer = self.setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      self.clearTimeout(timer);
      resolve(false);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function stopFetchLoop() {
  fetchLoopToken += 1;
  if (fetchAbort) {
    try {
      fetchAbort.abort();
    } catch (_) {
      // Ignore
    }
    fetchAbort = null;
  }
}

function parseMGP1(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < WIRE_HEADER_SIZE) {
    throw new Error('MGP1 segment shorter than 32-byte header');
  }

  const bytes = new Uint8Array(buffer);
  if (
    bytes[0] !== MAGIC_0 ||
    bytes[1] !== MAGIC_1 ||
    bytes[2] !== MAGIC_2 ||
    bytes[3] !== MAGIC_3
  ) {
    throw new Error('MGP1 segment invalid magic');
  }

  const view = new DataView(buffer);
  const flags = view.getUint16(4, true);
  const packetCount = view.getUint16(6, true);
  if (packetCount === 0 || packetCount > MAX_PACKETS_PER_SEGMENT) {
    throw new Error(`MGP1 segment invalid packet count: ${packetCount}`);
  }

  const seq = readUint64LE(view, 8);
  const startSample = readUint64LE(view, 16);
  const captureMonoMs = view.getFloat64(24, true);
  if (!Number.isFinite(captureMonoMs)) {
    throw new Error('MGP1 segment invalid CaptureMonoMs');
  }

  const frames = new Array(packetCount);
  let off = WIRE_HEADER_SIZE;
  for (let i = 0; i < packetCount; i++) {
    if (off + 2 > bytes.length) {
      throw new Error('MGP1 segment truncated packet length');
    }
    const pktLen = view.getUint16(off, true);
    off += 2;
    if (pktLen === 0 || pktLen > MAX_OPUS_FRAME_BYTES || off + pktLen > bytes.length) {
      throw new Error(`MGP1 segment invalid packet length: ${pktLen}`);
    }
    // Zero-copy subarray view over the transferred ArrayBuffer
    frames[i] = bytes.subarray(off, off + pktLen);
    off += pktLen;
  }

  if (off !== bytes.length) {
    throw new Error('MGP1 segment has unexpected trailing bytes');
  }

  return {
    flags,
    packetCount,
    seq,
    startSample,
    captureMonoMs,
    frames,
  };
}

function ensureStandaloneBuffer(f32, avoidBuf) {
  if (
    f32.byteOffset === 0 &&
    f32.buffer.byteLength === f32.byteLength &&
    f32.buffer !== avoidBuf
  ) {
    return f32.buffer;
  }
  return f32.slice().buffer;
}

async function ensureDecoder() {
  if (decoder) return decoder;
  // preSkip: 0 is intentional and mandatory for mid-stream Party Mode segments:
  // the Go demuxer drains >400 ms (>=19,200 samples >> 312-sample OpusHead pre-skip)
  // before locking (anchorSample, anchorMonoMs), so every 20 ms Opus packet decodes
  // to an exact 960-sample frame with 0-sample offset between warm and mid-stream joiners.
  const dec = new OpusDecoder({
    sampleRate: 48000,
    channels: 2,
    preSkip: 0,
  });
  await dec.ready;
  decoder = dec;
  return decoder;
}

async function resetDecoderState() {
  lastSeq = 0;
  if (!decoder) return;
  try {
    await decoder.reset();
  } catch (_) {
    try {
      decoder.free();
    } catch (_) {
      // Ignore
    }
    decoder = null;
    await ensureDecoder();
  }
}

async function decodeMGP1Segment(msgGen, reqSeq, buffer, forceDiscontinuityFlag) {
  if (closed || msgGen !== currentGen) return;

  try {
    const dec = await ensureDecoder();
    if (closed || msgGen !== currentGen) return;

    const parsed = parseMGP1(buffer);
    const wireDiscontinuity = (parsed.flags & FLAG_DISCONTINUITY) !== 0;
    const seqGap = lastSeq > 0 && parsed.seq !== lastSeq + 1;
    const forceDiscontinuity = Boolean(forceDiscontinuityFlag);
    const needDecoderReset = lastSeq > 0 && (wireDiscontinuity || seqGap || forceDiscontinuity);

    if (needDecoderReset) {
      await dec.reset();
      if (closed || msgGen !== currentGen) return;
    }

    const discontinuity = lastSeq === 0 || wireDiscontinuity || seqGap || forceDiscontinuity;
    const decoded = dec.decodeFrames(parsed.frames);

    if (!decoded || !decoded.channelData || decoded.channelData.length === 0 || decoded.samplesDecoded <= 0) {
      self.postMessage({
        type: 'decode-error',
        gen: msgGen,
        seq: parsed.seq,
        message: 'Opus decoder returned 0 samples',
      });
      return;
    }

    const leftArr = decoded.channelData[0];
    const rightArr = decoded.channelData.length > 1 ? decoded.channelData[1] : leftArr.slice();
    const leftBuf = ensureStandaloneBuffer(leftArr, null);
    const rightBuf = ensureStandaloneBuffer(rightArr, leftBuf);

    lastSeq = parsed.seq;

    if (workletPort) {
      workletPort.postMessage(
        {
          type: 'pcm',
          gen: msgGen,
          seq: parsed.seq,
          flags: parsed.flags,
          startSample: parsed.startSample,
          captureMonoMs: parsed.captureMonoMs,
          samplesDecoded: decoded.samplesDecoded,
          discontinuity,
          left: leftBuf,
          right: rightBuf,
        },
        [leftBuf, rightBuf],
      );
    }

    self.postMessage({
      type: 'decoded',
      gen: msgGen,
      seq: parsed.seq,
      samplesDecoded: decoded.samplesDecoded,
      captureMonoMs: parsed.captureMonoMs,
      discontinuity,
      decodeErrors: Array.isArray(decoded.errors) ? decoded.errors.length : 0,
    });
  } catch (err) {
    self.postMessage({
      type: 'decode-error',
      gen: msgGen,
      seq: Number(reqSeq) || 0,
      message: err && err.message ? err.message : String(err),
    });
  }
}

async function apiJoinInWorker(stationSlug, prevSid, signal) {
  const res = await fetch(`/api/party/${encodeURIComponent(stationSlug)}/join`, {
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

async function runFetchLoop(gen, token, params, signal) {
  const stationSlug = params.stationSlug || '';
  let sid = params.sid || '';
  let epochId = params.epochId || '';
  let segMs = Number(params.segMs) > 0 ? Number(params.segMs) : 500;
  let targetDelayMs = Number(params.targetDelayMs) > 0 ? Number(params.targetDelayMs) : 2500;
  let nextSeq = Number(params.nextSeq) > 0 ? Number(params.nextSeq) : 1;
  let forceDiscontinuity = params.forceDiscontinuity !== false;
  let needRejoin = Boolean(params.forceRejoinFirst);
  let backoffMs = 120;

  while (!closed && gen === currentGen && token === fetchLoopToken && !signal.aborted) {
    try {
      if (needRejoin || !sid) {
        self.postMessage({
          type: 'fetch-status',
          gen,
          status: 'reconnecting',
          detail: 'rejoining party session...',
        });
        const joinData = await apiJoinInWorker(stationSlug, sid, signal);
        if (closed || gen !== currentGen || token !== fetchLoopToken || signal.aborted) return;

        const prevHead = nextSeq;
        sid = (joinData && joinData.sid) || '';
        const newEpoch = (joinData && joinData.epoch_id) || epochId;
        const epochChanged = Boolean(newEpoch && epochId && newEpoch !== epochId);
        let resetWorklet = false;

        if (Number(joinData && joinData.seg_ms) > 0) {
          segMs = Number(joinData.seg_ms);
        }
        if (Number(joinData && joinData.target_delay_ms) > 0) {
          targetDelayMs = Number(joinData.target_delay_ms);
        }

        const headSeq = Number(joinData && joinData.head_seq) || 0;
        if (epochChanged) {
          epochId = newEpoch;
          nextSeq = computeStartSeq(headSeq, targetDelayMs, segMs);
          forceDiscontinuity = true;
          resetWorklet = true;
          await resetDecoderState();
        } else if (headSeq > 0 && prevHead < headSeq - 24) {
          nextSeq = computeStartSeq(headSeq, targetDelayMs, segMs);
          forceDiscontinuity = true;
        } else if (newEpoch && !epochId) {
          epochId = newEpoch;
        }

        self.postMessage({
          type: 'session-rejoined',
          gen,
          sid,
          epochId,
          segMs,
          targetDelayMs,
          partyListeners: Number(joinData && joinData.party_listeners) || 0,
          monoMs: Number(joinData && joinData.mono_ms),
          wallMs: Number(joinData && joinData.wall_ms),
          epochChanged,
          resetWorklet,
        });

        needRejoin = false;
        backoffMs = 120;
        self.postMessage({
          type: 'fetch-status',
          gen,
          status: 'buffering',
          detail: '',
        });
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

      if (closed || gen !== currentGen || token !== fetchLoopToken || signal.aborted) return;

      const hdrEpoch = res.headers.get('X-Party-Epoch-ID');
      if (hdrEpoch && epochId && hdrEpoch !== epochId) {
        epochId = hdrEpoch;
        needRejoin = true;
        forceDiscontinuity = true;
        await resetDecoderState();
        self.postMessage({
          type: 'epoch-changed',
          gen,
          epochId,
        });
        continue;
      }

      const hdrHeadRaw = res.headers.get('X-Party-Head-Seq');
      const hdrHeadSeq = hdrHeadRaw ? Number(hdrHeadRaw) : 0;

      if (res.status === 200) {
        const buf = await res.arrayBuffer();
        if (closed || gen !== currentGen || token !== fetchLoopToken || signal.aborted) return;

        if (buf.byteLength >= WIRE_HEADER_SIZE) {
          await decodeMGP1Segment(gen, reqSeq, buf, forceDiscontinuity);
          forceDiscontinuity = false;
        }

        nextSeq = reqSeq + 1;
        backoffMs = 120;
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
        backoffMs = 120;
        continue;
      }

      if (res.status === 401) {
        // IP changed (Wi-Fi <-> 5G handoff) or session TTL expired — silent rejoin right inside Worker
        needRejoin = true;
        backoffMs = 120;
        self.postMessage({ type: 'session-handoff', gen });
        continue;
      }

      if (res.status === 404) {
        // Future/out-of-range seq (e.g. ingest pipeline restarted and reset seq counter)
        if (hdrHeadSeq > 0) {
          nextSeq = computeStartSeq(hdrHeadSeq, targetDelayMs, segMs);
          forceDiscontinuity = true;
          await resetDecoderState();
          self.postMessage({ type: 'reset-worklet', gen });
          backoffMs = 120;
          continue;
        }
        const ok = await abortableSleep(backoffMs, signal);
        if (!ok) return;
        backoffMs = Math.min(2000, Math.round(backoffMs * 1.5));
        continue;
      }

      if (res.status === 503) {
        // SegNotYet after bounded long-poll or transient ingest restart — unthrottled Worker retry
        if (hdrHeadSeq > 0 && hdrHeadSeq > reqSeq + 8) {
          nextSeq = computeStartSeq(hdrHeadSeq, targetDelayMs, segMs);
          forceDiscontinuity = true;
          backoffMs = 120;
          continue;
        }
        const ok = await abortableSleep(backoffMs, signal);
        if (!ok) return;
        backoffMs = Math.min(1500, Math.round(backoffMs * 1.35));
        continue;
      }

      if (res.status === 403 || res.status === 429) {
        self.postMessage({
          type: 'fetch-status',
          gen,
          status: 'reconnecting',
          detail: `Party stream rejected (${res.status})`,
        });
        const ok = await abortableSleep(Math.max(1500, backoffMs), signal);
        if (!ok) return;
        backoffMs = Math.min(5000, backoffMs * 2);
        continue;
      }

      const ok = await abortableSleep(backoffMs, signal);
      if (!ok) return;
      backoffMs = Math.min(2500, Math.round(backoffMs * 1.5));
    } catch (err) {
      if (closed || gen !== currentGen || token !== fetchLoopToken || signal.aborted || (err && err.name === 'AbortError')) {
        return;
      }
      self.postMessage({
        type: 'fetch-status',
        gen,
        status: 'reconnecting',
        detail: 'network interrupted — retrying...',
      });
      const ok = await abortableSleep(backoffMs, signal);
      if (!ok) return;
      backoffMs = Math.min(2500, Math.round(backoffMs * 1.5));
    }
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'init') {
    stopFetchLoop();
    closed = false;
    currentGen = Number(msg.gen) || 0;
    lastSeq = 0;
    if (msg.workletPort) {
      if (workletPort) {
        try {
          workletPort.close();
        } catch (_) {
          // Ignore
        }
      }
      workletPort = msg.workletPort;
    }
    try {
      await ensureDecoder();
      self.postMessage({ type: 'ready', gen: currentGen });
    } catch (err) {
      self.postMessage({
        type: 'error',
        gen: currentGen,
        fatal: true,
        message: err && err.message ? err.message : String(err),
      });
    }
    return;
  }

  if (msg.type === 'stop-fetch') {
    stopFetchLoop();
    return;
  }

  if (msg.type === 'start-fetch') {
    if (closed) return;
    const msgGen = Number(msg.gen) || 0;
    if (msgGen !== currentGen) return;
    stopFetchLoop();
    await ensureDecoder();
    if (closed || msgGen !== currentGen) return;
    const ctrl = new AbortController();
    fetchAbort = ctrl;
    const token = fetchLoopToken;
    runFetchLoop(msgGen, token, msg, ctrl.signal);
    return;
  }

  if (msg.type === 'reset') {
    stopFetchLoop();
    const nextGen = Number(msg.gen) || currentGen;
    currentGen = nextGen;
    await resetDecoderState();
    self.postMessage({ type: 'reset-ack', gen: currentGen });
    return;
  }

  if (msg.type === 'close') {
    stopFetchLoop();
    closed = true;
    currentGen += 1;
    lastSeq = 0;
    if (workletPort) {
      try {
        workletPort.close();
      } catch (_) {
        // Ignore
      }
      workletPort = null;
    }
    if (decoder) {
      try {
        decoder.free();
      } catch (_) {
        // Ignore
      }
      decoder = null;
    }
    return;
  }

  if (msg.type === 'decode') {
    await decodeMGP1Segment(Number(msg.gen) || 0, msg.seq, msg.buffer, msg.forceDiscontinuity);
  }
}

async function drainQueue() {
  if (draining) return;
  draining = true;
  try {
    while (queue.length > 0) {
      const next = queue.shift();
      await handleMessage(next);
    }
  } finally {
    draining = false;
  }
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;

  // On reset/close/stop-fetch, immediately cancel active worker fetches and drop superseded jobs
  if (msg.type === 'reset') {
    stopFetchLoop();
    const nextGen = Number(msg.gen) || currentGen;
    for (let i = queue.length - 1; i >= 0; i--) {
      const t = queue[i].type;
      if ((t === 'decode' || t === 'start-fetch') && (Number(queue[i].gen) || 0) !== nextGen) {
        queue.splice(i, 1);
      }
    }
  } else if (msg.type === 'stop-fetch') {
    stopFetchLoop();
  } else if (msg.type === 'close') {
    stopFetchLoop();
    queue.length = 0;
  }

  queue.push(msg);
  drainQueue();
};
