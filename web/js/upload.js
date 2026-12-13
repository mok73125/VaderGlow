/**
 * VaderGlow — the upload sequence, ported from FlyGlow's HidDock worker
 * (MIT, PsinaDev) and verified against OpenFlydigi's charger.py tests.
 *
 * The wire ritual, in order:
 *
 *   1. cmd 97 "start" — payload `0A 00 00 <packs hi> <packs lo>` in a
 *      32-byte report, 1000 ms for its ack. The `0A` is the literal
 *      Flydigi puts at array[5]; the dock refuses anything else.
 *   2. cmd 98 packs — `<total hi> <total lo> <index hi> <index lo>
 *      <size> <≤50 B>` in 64-byte reports, back-to-back. Each pack gets
 *      three 600 ms attempts, then the upload aborts with the packet
 *      number so the user knows to send it again.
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

import { CMD, LED_COUNT, MAX_FRAMES, blobPacks, serialiseBlob } from './protocol.js';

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
    const chunk = packs[i];
    const payload = new Uint8Array(5 + chunk.length);
    payload[0] = (total >> 8) & 0xff;
    payload[1] = total & 0xff;
    payload[2] = (i >> 8) & 0xff;
    payload[3] = i & 0xff;
    payload[4] = chunk.length;
    payload.set(chunk, 5);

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