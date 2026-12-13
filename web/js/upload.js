/**
 * VaderGlow — the blob-write sequences: the full-config upload (cmds
 * 97/98) and the live single frame (cmds 22/23).
 *
 * The config-upload ritual, ported from FlyGlow's HidDock worker (MIT,
 * PsinaDev) and verified against OpenFlydigi's charger.py tests:
 *
 *   1. cmd 97 "start" — payload `0A 00 00 <packs hi> <packs lo>` in a
 *      32-byte report, 1000 ms for its ack. The `0A` is the literal
 *      Flydigi puts at array[5]; the dock refuses anything else.
 *   2. cmd 98 packs — `<total hi> <total lo> <index hi> <index lo>
 *      <size> <≤50 B>` in 64-byte reports, back-to-back. Each pack gets
 *      three 600 ms attempts, then the upload aborts with the packet
 *      number so the user knows to send it again.
 *
 * The live-frame ritual (cmds 22/23, from the SDK's `WriteRgbConfig`) is
 * the same shape with two differences: the start payload has no `0A`
 * literal and goes out unpadded, and the frame is display-only — the dock
 * never stores it, so a config upload still plays afterwards.
 *
 * `total` is the pack *count*, not the blob length — a 200-frame animation
 * is ~97 KB and would not fit a 16-bit byte count. We advertise
 * `ceil(len / 50)`, the true count; Flydigi's own apps advertise
 * `len // 50 + 1`, which over-promises by one whenever the blob divides
 * evenly, and the dock then waits forever for a pack that never comes.
 *
 * No heartbeats are interleaved, and none can be: hid.js writes through a
 * single in-flight chain (mirroring charger.py's dock.claim()), so an
 * upload runs as a strict sequence of exchanges — start, then each pack,
 * one after another — no matter what else the bench asks the dock for
 * meanwhile.
 */

import {
  CMD, LED_COUNT, MAX_FRAMES, blobPacks, packPayload,
  rgbStartPayload, serialiseBlob,
} from './protocol.js';

export const PACK_BYTES = 50;        // the dock's own chunk size
export const START_TIMEOUT_MS = 1000; // cmd 97 ack budget
export const PACK_TIMEOUT_MS = 600;   // per-pack ack budget
export const PACK_ATTEMPTS = 3;       // retries per pack before aborting

/**
 * Flatten an effect-style config (`frames: [Uint8Array, ...]`) into the
 * blob the dock receives. Everything serialiseBlob validates still applies.
 *
 * @param {object} cfg {frameCount, period, brightness, mode, direction,
 *                      colours?, frames: [per-frame RGB byte arrays]}
 * @returns {Uint8Array}
 */
export function configToBlob(cfg) {
  const frames = cfg.frames || [];
  if (frames.length !== cfg.frameCount) {
    throw new Error(
      `config declares ${cfg.frameCount} frames but holds ${frames.length}`);
  }
  const flat = new Uint8Array(cfg.frameCount * LED_COUNT * 3);
  frames.forEach((frame, i) => {
    if (!frame || frame.length !== LED_COUNT * 3) {
      throw new Error(
        `frame ${i} holds ${frame ? frame.length : 0} bytes, ` +
        `expected ${LED_COUNT * 3} (${LED_COUNT} LEDs × 3)`);
    }
    flat.set(frame, i * LED_COUNT * 3);
  });
  return serialiseBlob({ ...cfg, framesFlat: flat });
}

/**
 * Upload a serialised blob to a connected dock.
 *
 * @param {import('./hid.js').DockLink} link connected transport
 * @param {Uint8Array} blob output of serialiseBlob / configToBlob
 * @param {object} opts
 *   onProgress   (fraction: number) => void, every 8 packs and the last
 *   startTimeout packTimeout packAttempts  timing overrides (tests shrink them)
 * @throws Error with the user-facing message on refusal or stall
 */
export async function uploadBlob(link, blob, opts = {}) {
  const {
    onProgress,
    startTimeout = START_TIMEOUT_MS,
    packTimeout = PACK_TIMEOUT_MS,
    packAttempts = PACK_ATTEMPTS,
  } = opts;

  if (!(blob instanceof Uint8Array) || blob.length < 6) {
    throw new Error('Nothing to upload — the blob is missing its header.');
  }
  // The same gate FlyGlow runs before it opens the device: the frame count
  // is one byte, and the frame data must match it exactly or the dock walks
  // its memory at offsets that are not multiples of three and plays noise.
  const frameCount = blob[0];
  if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > MAX_FRAMES) {
    throw new Error(`The blob declares ${frameCount} frames; 1–${MAX_FRAMES} can be uploaded.`);
  }
  const colourCount = blob[5];
  const expected = 6 + colourCount * 3 + frameCount * LED_COUNT * 3;
  if (blob.length !== expected) {
    throw new Error(
      `The blob declares ${frameCount} frames and ${colourCount} colours ` +
      `(${expected} bytes) but holds ${blob.length}.`);
  }

  const packs = blobPacks(blob, PACK_BYTES);
  const total = packs.length;
  if (total > 0xffff) {
    throw new Error(`${total} packs will not fit the 16-bit pack count.`);
  }

  // -- start -----------------------------------------------------------------
  const start = Uint8Array.from([0x0a, 0x00, 0x00, (total >> 8) & 0xff, total & 0xff]);
  try {
    await link.send(CMD.WRITE_LED_START, start, {
      size: 32, timeout: startTimeout, note: 'upload start',
    });
  } catch (err) {
    if (err && err.timeout) throw new Error('The dock did not accept the upload.');
    throw err;
  }

  // -- packs -------------------------------------------------------------------
  for (let i = 0; i < total; i++) {
    const payload = packPayload(total, i, packs[i]);

    let acked = false;
    for (let attempt = 0; attempt < packAttempts && !acked; attempt++) {
      try {
        await link.send(CMD.WRITE_LED_PACK, payload, {
          size: 64, timeout: packTimeout, note: `pack ${i + 1}/${total}`,
        });
        acked = true;
      } catch (err) {
        if (!(err && err.timeout)) throw err;
      }
    }
    if (!acked) {
      throw new Error(
        `The dock stopped responding at packet ${i + 1} of ${total}. ` +
        `Send the animation again.`);
    }
    if (onProgress && (i % 8 === 0 || i === total - 1)) onProgress((i + 1) / total);
  }
}

/**
 * Write one live frame to the dock — cmds 22/23 (`WriteRgbConfig`), the
 * editor's live-preview path. Same pack ritual as uploadBlob with the
 * SDK's two twists: the start carries no `0A` literal and goes out
 * unpadded, and the frame is display-only — the dock never stores it, so
 * whatever config is loaded keeps playing once the frame stops refreshing.
 *
 * @param {import('./hid.js').DockLink} link connected transport
 * @param {Uint8Array} blob output of singleFrameBlob
 * @param {object} opts same overrides as uploadBlob
 * @throws Error with the user-facing message on refusal or stall
 */
export async function writeRgbFrame(link, blob, opts = {}) {
  const {
    onProgress,
    startTimeout = START_TIMEOUT_MS,
    packTimeout = PACK_TIMEOUT_MS,
    packAttempts = PACK_ATTEMPTS,
  } = opts;

  if (!(blob instanceof Uint8Array) || blob.length < 5) {
    throw new Error('Nothing to write — the frame is missing its header.');
  }
  if (blob[0] !== 0) {
    throw new Error(
      `A live frame blob starts with 0x${blob[0].toString(16)}; the format hardcodes 0 there.`);
  }
  const ledCount = (blob.length - 2) / 3;
  if (!Number.isInteger(ledCount) || ledCount < 1 || ledCount > LED_COUNT) {
    throw new Error(
      `A live frame holds ${blob.length - 2} data bytes; ` +
      `RGB triples for 1–${LED_COUNT} LEDs only.`);
  }

  const packs = blobPacks(blob, PACK_BYTES);
  const total = packs.length;

  // -- start: unpadded, and without the 0A the config upload opens with ------
  try {
    await link.send(CMD.WRITE_RGB_START, rgbStartPayload(total), {
      timeout: startTimeout, note: 'rgb start',
    });
  } catch (err) {
    if (err && err.timeout) throw new Error('The dock did not accept the frame.');
    throw err;
  }

  // -- packs -------------------------------------------------------------------
  for (let i = 0; i < total; i++) {
    const payload = packPayload(total, i, packs[i]);

    let acked = false;
    for (let attempt = 0; attempt < packAttempts && !acked; attempt++) {
      try {
        await link.send(CMD.WRITE_RGB_PACK, payload, {
          size: 64, timeout: packTimeout, note: `pack ${i + 1}/${total}`,
        });
        acked = true;
      } catch (err) {
        if (!(err && err.timeout)) throw err;
      }
    }
    if (!acked) {
      throw new Error(
        `The dock stopped responding at packet ${i + 1} of ${total}. ` +
        `Send the frame again.`);
    }
    if (onProgress && (i % 8 === 0 || i === total - 1)) onProgress((i + 1) / total);
  }
}