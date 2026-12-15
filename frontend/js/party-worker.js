/* party-worker.js — Same-origin ES Module Worker: MGP1 wire parser + vendored WASM Opus decoder */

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

// Explicit FIFO queue guarantees strict ordering around async decoder.ready / decoder.reset()
const queue = [];
let draining = false;

function readUint64LE(view, offset) {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  return hi * 4294967296 + lo;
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

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'init') {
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

  if (msg.type === 'reset') {
    const nextGen = Number(msg.gen) || currentGen;
    currentGen = nextGen;
    lastSeq = 0;
    if (decoder) {
      try {
        await decoder.reset();
      } catch (_) {
        // Recreate cleanly if reset fails
        try {
          decoder.free();
        } catch (_) {
          // Ignore
        }
        decoder = null;
        await ensureDecoder();
      }
    }
    self.postMessage({ type: 'reset-ack', gen: currentGen });
    return;
  }

  if (msg.type === 'close') {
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
    if (closed) return;
    const msgGen = Number(msg.gen) || 0;
    if (msgGen !== currentGen) return;

    try {
      const dec = await ensureDecoder();
      if (closed || msgGen !== currentGen) return;

      const parsed = parseMGP1(msg.buffer);
      const wireDiscontinuity = (parsed.flags & FLAG_DISCONTINUITY) !== 0;
      const seqGap = lastSeq > 0 && parsed.seq !== lastSeq + 1;
      const forceDiscontinuity = Boolean(msg.forceDiscontinuity);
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
        seq: Number(msg.seq) || 0,
        message: err && err.message ? err.message : String(err),
      });
    }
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

  // On reset/close, immediately drop queued decode jobs from superseded generations
  if (msg.type === 'reset') {
    const nextGen = Number(msg.gen) || currentGen;
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].type === 'decode' && (Number(queue[i].gen) || 0) !== nextGen) {
        queue.splice(i, 1);
      }
    }
  } else if (msg.type === 'close') {
    queue.length = 0;
  }

  queue.push(msg);
  drainQueue();
};
