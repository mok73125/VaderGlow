/**
 * VaderGlow — a stand-in for a connected CD2 dock, ported from OpenFlydigi's
 * `flydigi/mock/dock.py` (MIT © 2026 Mikalai Kaliaha), so the bench needs no
 * hardware.
 *
 * Answers the reads and writes upload.js makes, in the dock's own framing:
 * request magic at [1]/[2] with a report-id byte at [0] going in, reply
 * starting at the magic coming back, and a reply checksum at [2 + length]
 * where a request's is at [3 + length]. That asymmetry is real, so this fake
 * builds every reply the way the dock does rather than echoing.
 *
 * A packet with a bad checksum draws no reply at all — what the real dock
 * does, and what makes a framing bug look like silence instead of an error.
 *
 * It reassembles LED writes: `ledBlob` holds what was actually received and
 * `frameCount` is read out of it, not out of what the caller intended. The
 * commit happens only when the number of packs received equals the number
 * the 97-start advertised.
 *
 * Defaults are the ones a real dock reported: firmware 0.0.3.9, charger type
 * 0, all three sleep/sync/close switches on, power display off.
 */

import { CMD } from './protocol.js';

export const FAKE_UID = new Uint8Array([
  0x19, 0x60, 0xf0, 0xf1, 0xf2, 0xcd, 0xab, 0x52, 0xef, 0xe7, 0xbc, 0x06, 0x58,
]);
export const FAKE_FIRMWARE = [0x00, 0x39]; // -> "0.0.3.9"

/** "0.0.3.9" -> two bytes of packed nibbles; garbage -> all-zero ("not reported"). */
export function parseFirmware(value) {
  if (typeof value === 'string') {
    const parts = value.split('.');
    if (parts.length !== 4 || !parts.every((p) => /^\d+$/.test(p) && Number(p) < 16)) {
      return [0x00, 0x00];
    }
    const [a, b, c, d] = parts.map(Number);
    return [(a << 4) | b, (c << 4) | d];
  }
  return [value[0], value[1]];
}

export class FakeDock {
  constructor(opts = {}) {
    this.deviceType = opts.deviceType || 0;
    this.uid = opts.uid || FAKE_UID;
    this.nickname = opts.nickname || null;
    this.firmware = parseFirmware(opts.firmware || FAKE_FIRMWARE);
    this.docked = !!opts.docked;
    this.battery = opts.battery || 0;
    this.claims = 0;
    this.badChecksums = 0;
    this.unanswered = [];
    this.settings = {
      [CMD.SLEEP_WHEN_CHARGING]: true,
      [CMD.LED_SYNC]: true,
      [CMD.CLOSE_WITH_SYSTEM]: true,
      [CMD.SHOW_ANIMATION]: false,
    };
    // The header a dock ships with, and the frame memory behind it. Kept
    // separate because that is how the hardware behaves: a config write does
    // not clear the frames, which is how a short write shows up as the
    // previous animation in fragments.
    this.led = {
      mode: 9, brightness: 50, period: 2, direction: 0,
      colours: [[0, 116, 255]], frames: [], useColourCount: null,
    };
    this.ledBlob = new Uint8Array(0);
    this.packs = [];
    this.advertisedPacks = null;
    // Live single-frame writes (cmds 22/23) are display-only: they reassemble
    // into their own buffer and never touch ledBlob/led, because the real dock
    // does not store a frame written through the RGB path.
    this.rgbBlob = new Uint8Array(0);
    this.rgbPacks = [];
    this.rgbAdvertisedPacks = null;
  }

  // -- transport -----------------------------------------------------------

  /**
   * Feed one output report (with or without the leading 0x00 report-id byte)
   * and get back an array of reply frames. Mirrors dock.py's `send`: short or
   * malformed input draws nothing, a bad checksum draws nothing and is
   * counted, an unknown command is recorded in `unanswered`.
   * @param {Uint8Array} report
   * @returns {Uint8Array[]} replies, each starting at the magic
   */
  send(report) {
    report = report instanceof Uint8Array ? report : Uint8Array.from(report);
    let off = 0;
    if (report[0] === 0x00 && report.length > 3 && report[1] === 0x5a && report[2] === 0xa5) off = 1;
    if (report.length - off < 5 || report[off] !== 0x5a || report[off + 1] !== 0xa5) return [];
    const cmd = report[off + 2];
    const length = report[off + 3]; // counts cmd + len itself; payload is length-2 bytes
    // Request checksum sits at [off + 2 + length] over [off + 2, off + 2 + length)
    // — the same span buildPacket writes it over. The reply's is one byte
    // earlier ([2 + len]); that asymmetry is real but replies are never
    // checked here.
    const want = report[off + 2 + length];
    let sum = 0;
    for (let i = off + 2; i < off + 2 + length; i++) sum = (sum + report[i]) & 0xff;
    if (sum !== want) {
      this.badChecksums++;
      return [];
    }
    const payload = report.slice(off + 4, off + 2 + length);
    const handlers = {
      [CMD.HEARTBEAT]: () => this._heartbeat(),
      [CMD.READ_NICKNAME]: () => this._readNickname(),
      [CMD.READ_UID]: () => this._readUid(),
      [CMD.WRITE_NICKNAME]: () => this._writeNickname(payload),
      [CMD.READ_LED]: () => this._readLed(),
      [CMD.WRITE_LED_START]: () => this._writeStart(payload),
      [CMD.WRITE_LED_PACK]: () => this._writePack(payload),
      [CMD.WRITE_RGB_START]: () => this._rgbStart(payload),
      [CMD.WRITE_RGB_PACK]: () => this._rgbPack(payload),
    };
    if (handlers[cmd]) return handlers[cmd]();
    if (cmd in this.settings) return this._switch(cmd, payload);
    this.unanswered.push(cmd);
    return [];
  }

  static reply(cmd, body = new Uint8Array(0)) {
    // `5a a5 cmd len body... crc`, with the checksum where the dock puts it:
    // at [2 + len] over [2, 2 + len). The 97 ack's is an exception on real
    // hardware ([3 + len]), but replies are never checksum-verified, so the
    // standard position is what the fake emits for all of them.
    const out = new Uint8Array(5 + body.length);
    out[0] = 0x5a; out[1] = 0xa5; out[2] = cmd; out[3] = 2 + body.length;
    out.set(body, 4);
    let sum = 0;
    for (let i = 2; i < 2 + out[3]; i++) sum = (sum + out[i]) & 0xff;
    out[4 + body.length] = sum;
    return [out];
  }

  // -- reads -----------------------------------------------------------------

  _heartbeat() {
    // body[0] lands at raw[4], so every offset here is the parser's minus
    // four. 18 bytes gives a length byte of 0x14, which is what the real
    // dock sent. The status report follows the reply, as a real dock sends
    // one about once a second.
    const body = new Uint8Array(18);
    body[2] = this.deviceType;
    body[11] = 0x01; // chip type
    body[12] = this.firmware[0];
    body[13] = this.firmware[1];
    body[14] = this.settings[CMD.SLEEP_WHEN_CHARGING] ? 1 : 0;
    body[15] = this.settings[CMD.LED_SYNC] ? 1 : 0;
    body[16] = this.settings[CMD.CLOSE_WITH_SYSTEM] ? 1 : 0;
    body[17] = this.settings[CMD.SHOW_ANIMATION] ? 1 : 0;
    return FakeDock.reply(CMD.HEARTBEAT, body).concat(this._status());
  }

  _status() {
    // body[3] -> raw[7] docked, body[4] -> raw[8] battery, as the service
    // layer's raw-data handler reads them.
    const body = new Uint8Array(6);
    body[3] = this.docked ? 1 : 0;
    body[4] = this.battery & 0xff;
    return FakeDock.reply(CMD.REPORT_STATUS, body);
  }

  _readUid() {
    const body = new Uint8Array(2 + this.uid.length);
    body.set(this.uid, 2);
    return FakeDock.reply(CMD.READ_UID, body);
  }

  _readNickname() {
    // The unset reply is the one a real dock gave: `5a a5 02 04 01 00 07`,
    // length 4, which is exactly Flydigi's `data[3] > 4` test failing.
    if (!this.nickname) return FakeDock.reply(CMD.READ_NICKNAME, Uint8Array.from([0x01, 0x00]));
    const name = new TextEncoder().encode(this.nickname);
    const body = new Uint8Array(2 + name.length);
    body[0] = 0x01; body[1] = 0x00;
    body.set(name, 2);
    return FakeDock.reply(CMD.READ_NICKNAME, body);
  }

  _readLed() {
    const cfg = this.led;
    const body = new Uint8Array(5 + cfg.colours.length * 3);
    body[0] = cfg.mode; body[1] = cfg.brightness; body[2] = cfg.period;
    body[3] = cfg.direction; body[4] = cfg.colours.length;
    cfg.colours.forEach((c, i) => body.set(c, 5 + i * 3));
    return FakeDock.reply(CMD.READ_LED, body);
  }

  // -- writes ---------------------------------------------------------------

  _switch(cmd, payload) {
    this.settings[cmd] = !!payload[0];
    return FakeDock.reply(cmd, Uint8Array.from([0x00]));
  }

  _writeNickname(payload) {
    let end = payload.length;
    for (let i = 0; i < payload.length; i++) if (payload[i] === 0) { end = i; break; }
    this.nickname = new TextDecoder().decode(payload.subarray(0, end)).trim() || null;
    return FakeDock.reply(CMD.WRITE_NICKNAME, Uint8Array.from([0x00]));
  }

  _writeStart(payload) {
    if (payload[0] !== 10) return []; // the literal Flydigi put at array[5]
    this.advertisedPacks = (payload[3] << 8) | payload[4];
    this.packs = [];
    return FakeDock.reply(CMD.WRITE_LED_START, Uint8Array.from([0x00]));
  }

  _writePack(payload) {
    const index = (payload[2] << 8) | payload[3];
    const size = payload[4];
    this.packs.push([index, payload.slice(5, 5 + size)]);
    if (this.advertisedPacks != null && this.packs.length === this.advertisedPacks) {
      this._commit();
    }
    return FakeDock.reply(CMD.WRITE_LED_PACK, Uint8Array.from([0x00]));
  }

  _rgbStart(payload) {
    // Cmd 22's payload is `[startIndex hi, startIndex lo, packs hi, packs lo]`
    // with no `0A` literal and startIndex always 0 — so, unlike cmd 97, there
    // is nothing to reject here; the pack count sits at [2..3].
    this.rgbAdvertisedPacks = (payload[2] << 8) | payload[3];
    this.rgbPacks = [];
    return FakeDock.reply(CMD.WRITE_RGB_START, Uint8Array.from([0x00]));
  }

  _rgbPack(payload) {
    const index = (payload[2] << 8) | payload[3];
    const size = payload[4];
    this.rgbPacks.push([index, payload.slice(5, 5 + size)]);
    if (this.rgbAdvertisedPacks != null && this.rgbPacks.length === this.rgbAdvertisedPacks) {
      this._rgbCommit();
    }
    return FakeDock.reply(CMD.WRITE_RGB_PACK, Uint8Array.from([0x00]));
  }

  _rgbCommit() {
    const sorted = this.rgbPacks.slice().sort((a, b) => a[0] - b[0]);
    const total = sorted.reduce((n, [, p]) => n + p.length, 0);
    const blob = new Uint8Array(total);
    let o = 0;
    for (const [, p] of sorted) { blob.set(p, o); o += p.length; }
    this.rgbBlob = blob;
    this.rgbAdvertisedPacks = null;
  }

  _commit() {
    const sorted = this.packs.slice().sort((a, b) => a[0] - b[0]);
    const total = sorted.reduce((n, [, p]) => n + p.length, 0);
    const blob = new Uint8Array(total);
    let o = 0;
    for (const [, p] of sorted) { blob.set(p, o); o += p.length; }
    this.ledBlob = blob;
    const colourCount = blob[5];
    const colours = [];
    for (let i = 0; i < colourCount; i++) {
      colours.push([blob[6 + i * 3], blob[7 + i * 3], blob[8 + i * 3]]);
    }
    // Header order here mirrors the read: mode, brightness, period,
    // direction — transposed from the write's serialise order on purpose,
    // because that is what the hardware does.
    this.led = {
      mode: blob[3], brightness: blob[2], period: blob[1], direction: blob[4],
      colours, useColourCount: colourCount,
    };
  }

  // -- what a test wants to know ----------------------------------------------

  /** Frames as the *received bytes* declare, not as the caller meant. */
  get frameCount() { return this.ledBlob.length ? this.ledBlob[0] : 0; }

  /** The uploaded frames, parsed back out of the reassembled blob. */
  get frames() {
    if (!this.ledBlob.length) return [];
    const start = 6 + this.ledBlob[5] * 3;
    const out = [];
    let o = start;
    for (let f = 0; f < this.frameCount; f++) {
      const frame = [];
      for (let i = 0; i < 162; i++) {
        frame.push([this.ledBlob[o], this.ledBlob[o + 1], this.ledBlob[o + 2]]);
        o += 3;
      }
      out.push(frame);
    }
    return out;
  }

  /** The live single frame, reassembled from cmds 22/23 — or empty. */
  get liveFrame() {
    if (!this.rgbBlob.length) return null;
    const brightness = this.rgbBlob[1];
    const colours = [];
    for (let i = 0; i < 162; i++) {
      const o = 2 + i * 3;
      colours.push([this.rgbBlob[o], this.rgbBlob[o + 1], this.rgbBlob[o + 2]]);
    }
    return { brightness, colours };
  }
}