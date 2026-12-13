/**
 * VaderGlow — live-state tracking: what the dock is actually showing.
 *
 * The CD2 firmware is fire-and-forget: once a blob lands it plays without
 * further orders, and no command exposes the current frame or pixel data.
 * So "what's showing" is assembled from two honest sources:
 *
 *   - a measured config read-back (cmd 20), polled while connected, which
 *     reports mode/brightness/period/direction/palette — but not the
 *     frames;
 *   - our own upload record: when VaderGlow itself sent a blob, we know
 *     exactly what went in, and can estimate where playback sits from the
 *     clock (the dock's period unit is 20 ms per frame).
 *
 * If a polled config ever disagrees with what we last uploaded — or the
 * dock disconnects — the estimate is withdrawn and the panel says so.
 *
 * Nothing in this module touches I/O or the DOM: app.js polls, renders and
 * decides when to pause; the tests drive this directly.
 */

/** Period unit of the dock: one period step is 20 ms per frame. */
export const PERIOD_UNIT_MS = 20;

/**
 * The config a serialised blob implies, in the read-back (cmd 20) spelling.
 * The blob header order is frameCount, period, brightness, mode, direction,
 * colourCount (serialiseBlob); the read-back transposes the middle four to
 * mode, brightness, period, direction, colourCount (parseLedConfig).
 *
 * @param {Uint8Array} blob output of serialiseBlob / configToBlob
 */
export function expectedFromBlob(blob) {
  const colourCount = blob[5];
  const colours = [];
  for (let i = 0; i < colourCount && 8 + i * 3 < blob.length; i++) {
    colours.push([blob[6 + i * 3], blob[6 + i * 3 + 1], blob[6 + i * 3 + 2]]);
  }
  return {
    frameCount: blob[0], period: blob[1], brightness: blob[2],
    mode: blob[3], direction: blob[4], colourCount, colours,
  };
}

/**
 * Whether a polled cmd 20 config still matches what we last uploaded: the
 * five scalar fields plus the palette (values only when the count is
 * non-zero). A mismatch means the dock is showing something else, and any
 * playback estimate built on our upload record is void.
 *
 * @param {object} expected expectedFromBlob(blob)
 * @param {object} led      parseLedConfig(reply.data)
 */
export function configMatches(expected, led) {
  if (!expected || !led) return false;
  if (expected.mode !== led.mode || expected.brightness !== led.brightness ||
      expected.period !== led.period || expected.direction !== led.direction ||
      expected.colourCount !== led.colourCount) return false;
  const want = expected.colours || [];
  const got = led.colours || [];
  for (let i = 0; i < want.length; i++) {
    const a = want[i], b = got[i];
    if (!b || a[0] !== b[0] || a[1] !== b[1] || a[2] !== b[2]) return false;
  }
  return true;
}

/** One-line description of a polled cmd 20 config, for the panel's detail. */
function describeLed(led) {
  if (!led) return 'No cmd 20 read-back yet.';
  const seconds = (led.period * PERIOD_UNIT_MS) / 1000;
  return `Dock reports: mode ${led.mode}, brightness ${led.brightness}%, ` +
    `period ${led.period} (${seconds.toFixed(1)} s/frame), ` +
    `direction ${led.direction}, ${led.colourCount} colour(s).`;
}

function fmtClock(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * Session tracker for "what is the dock showing".
 *
 * Holds at most one record — the last blob VaderGlow itself uploaded — and
 * derives everything at snapshot time from the clock, so no timers live
 * here. app.js polls cmd 20, feeds the result to poll(), and renders
 * whatever snapshot() returns.
 */
export class LiveState {
  constructor() {
    this.record = null;      // {label, blob, expected, startedAt}
    this.lastLed = null;     // most recent parsed cmd 20 config
    this.disconnected = false;
  }

  /** Remember a successful upload; playback is assumed to start now. */
  recordUpload({ label, blob, startedAt = Date.now() }) {
    this.record = { label, blob, expected: expectedFromBlob(blob), startedAt };
    this.disconnected = false;
  }

  /** Feed a polled config in and get the current picture back. */
  poll(led, now = Date.now()) {
    if (led) this.lastLed = led;
    return this.snapshot(now);
  }

  /** Called when the link closes: the dock's content is no longer knowable. */
  invalidate() {
    this.disconnected = true;
    this.record = null;
  }

  /**
   * Called on every successful connect: the link is live again, but the
   * previous session's upload record does not carry over — the dock kept
   * whatever it was showing, from an app we may no longer be able to match.
   */
  reset() {
    this.record = null;
    this.lastLed = null;
    this.disconnected = false;
  }

  /**
   * Build the panel's picture right now.
   * @returns {{kind: 'disconnected'|'none'|'changed'|'known',
   *            text: string, detail: string,
   *            label?: string, frame?: number, frames?: number}}
   */
  snapshot(now = Date.now()) {
    if (this.disconnected) {
      return {
        kind: 'disconnected',
        text: 'Dock disconnected — what it is showing is unknown.',
        detail: '',
      };
    }
    if (!this.record) {
      return {
        kind: 'none',
        text: 'Nothing uploaded from this session.',
        detail: `${describeLed(this.lastLed)} The dock keeps whatever was ` +
          'last loaded into it, from any app.',
      };
    }
    const { label, expected, startedAt } = this.record;
    if (this.lastLed && !configMatches(expected, this.lastLed)) {
      return {
        kind: 'changed',
        label,
        text: `Content changed — the dock no longer matches "${label}".`,
        detail: `${describeLed(this.lastLed)} Playback position is unknown.`,
      };
    }
    const frameMs = expected.period * PERIOD_UNIT_MS;
    const elapsed = Math.max(0, now - startedAt);
    const frame = frameMs > 0
      ? Math.floor(elapsed / frameMs) % expected.frameCount
      : 0;
    const rate = frameMs > 0
      ? `one frame per ${(frameMs / 1000).toFixed(2)} s`
      : 'no playback clock (period 0)';
    return {
      kind: 'known',
      label,
      frame,
      frames: expected.frameCount,
      text: `≈ frame ${frame + 1}/${expected.frameCount} of "${label}"`,
      detail: `Uploaded at ${fmtClock(startedAt)}, ${rate} — estimated from ` +
        'the upload clock; the dock does not report playback position, and a ' +
        'change that keeps the same config would be invisible here.',
    };
  }
}