/**
 * VaderGlow — CD2 dock wire protocol (framing, commands, blob building).
 *
 * Pure logic, no I/O: shared by the WebHID transport, the fake dock and the
 * tests. Wire format (from FlyGlow's HidDock.cpp and the OpenFlydigi protocol
 * docs, CC0):
 *
 *   Request (inside a HID output report, after the report-id byte at [0]):
 *     [1..2] magic 5A A5
 *     [3]    command id
 *     [4]    length n = 2 + payload size (counts [3] and [4])
 *     [5..]  payload
 *     [3+n]  checksum: 8-bit sum of bytes [3, 3+n)
 *
 *   Reply (no report-id byte; starts at the magic):
 *     [0..1] magic 5A A5, [2] command id, [3] length, [4..] payload.
 *     Flydigi's stack matches replies on the command byte alone and never
 *     checks a reply checksum; neither do we.
 *
 * The dock declares no report ids (it is enumerated with report id 0), but
 * FlyGlow's proven encoder writes a literal 0x00 as the first report byte —
 * variant A, the default here. hid.js can switch to the bare framing
 * empirically if the dock turns out to want it.
 */

// ---- device -------------------------------------------------------------

export const VID = 0x37d7;
export const PID = 0x6001;

export const MAGIC1 = 0x5a;
export const MAGIC2 = 0xa5;

// ---- commands -----------------------------------------------------------

export const CMD = {
  HEARTBEAT: 1,
  READ_NICKNAME: 2,
  READ_UID: 4,
  SLEEP_WHEN_CHARGING: 17,
  LED_SYNC: 18,
  CLOSE_WITH_SYSTEM: 19,
  READ_LED: 20,
  WRITE_RGB_START: 22,   // single-frame RGB write — Space Station's live-preview path; bench probe button exercises it
  WRITE_RGB_PACK: 23,    // (see upload.js writeRgbFrame and README's protocol notes)
  WRITE_NICKNAME: 24,
  SHOW_ANIMATION: 25,   // charging-animation toggle; verified a real trigger on a Vader 5 Pro dock (see README)
  WRITE_LED_START: 97,   // 0x61
  WRITE_LED_PACK: 98,    // 0x62
  REPORT_STATUS: 239,    // unsolicited, ~1x/second
};

// ---- lighting geometry and limits ---------------------------------------

export const LED_COUNT = 162;
export const ROW_LENGTHS = [14, 15, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3];

export const MAX_FRAMES = 255;
export const SAFE_FRAMES = 200;
export const MODE_CUSTOM = 3;

export function frameBytes(frameCount) {
  return 6 + frameCount * LED_COUNT * 3;
}

export function packCount(totalLen) {
  // True count. Flydigi's own apps use len/50+1 (an off-by-one that leaves a
  // zero-filled pack); the dock only commits when the count it was told
  // matches what actually arrives, so we send the true count.
  return Math.ceil(totalLen / 50);
}

// ---- framing ------------------------------------------------------------

export function checksum(bytes, from, to) {
  let s = 0;
  for (let i = from; i < to; i++) s = (s + bytes[i]) & 0xff;
  return s;
}

/**
 * Build one output report for the dock.
 *
 * `prependReportId` selects variant A: a literal 0x00 report-id byte at [0]
 * (what FlyGlow and OpenFlydigi both write). The default is false — the bare
 * 5A A5 framing proven on the CD2, which ignores the 00 prefix. `size`
 * zero-pads the finished report to that total length, matching the SDK's
 * 32-byte command / 64-byte pack buffers; 0 means no padding (the dock
 * accepts short reports too).
 *
 * @param {number} cmd command id
 * @param {Uint8Array|null} payload payload bytes (may be empty)
 * @param {boolean} prependReportId variant A framing (default false)
 * @param {number} size total report length to pad to, including report id
 * @returns {Uint8Array} the report
 */
export function buildPacket(cmd, payload = new Uint8Array(0), prependReportId = false, size = 0) {
  payload = payload || new Uint8Array(0);
  const n = 2 + payload.length;               // [3]=cmd, [4]=n counts itself
  const bodyLen = 5 + payload.length;         // magic(2) + cmd + n + payload + sum
  const total = Math.max(bodyLen + (prependReportId ? 1 : 0), size);
  const report = new Uint8Array(total);
  let o = 0;
  if (prependReportId) { report[0] = 0x00; o = 1; }
  report[o] = MAGIC1;
  report[o + 1] = MAGIC2;
  report[o + 2] = cmd;
  report[o + 3] = n;
  report.set(payload, o + 4);
  report[o + 4 + payload.length] = checksum(report, o + 2, o + 2 + n); // over [cmd, payload)
  return report;
}

/**
 * Parse one input report into a reply, or null if it isn't one.
 * Input reports may or may not carry a leading report-id byte: strip a
 * leading 0x00 only when it is followed by the magic (a real packet could
 * otherwise be misread). Replies are matched on the command byte alone;
 * checksums are logged by callers, never enforced.
 *
 * @param {Uint8Array} report
 * @returns {{cmd: number, len: number, data: Uint8Array, raw: Uint8Array, ok: boolean}|null}
 *          `data` is the payload, `raw` the whole reply frame — heartbeat and
 *          uid parsers use the raw frame's offsets (FlyGlow's ParseAckData
 *          does the same); `ok` says whether the reply checksum verifies
 *          (for logging only — the stack never checks it)
 */
export function parseReply(report) {
  let off = 0;
  if (report.length > 3 && report[0] === 0x00 && report[1] === MAGIC1 && report[2] === MAGIC2) {
    off = 1;
  }
  if (report.length - off < 4) return null;
  if (report[off] !== MAGIC1 || report[off + 1] !== MAGIC2) return null;
  const cmd = report[off + 2];
  const len = report[off + 3]; // counts cmd and len itself; payload is len-2 bytes
  // Payload length clamped to what actually arrived; the stack matches on the
  // command byte alone and never verifies the checksum, so `ok` is for logs.
  const payloadLen = Math.max(0, Math.min(len - 2, report.length - off - 4));
  const raw = report.slice(off, off + 4 + Math.max(0, len - 2) + 1);
  const data = report.slice(off + 4, off + 4 + payloadLen);
  const ok = report.length >= off + len + 3 &&
    checksum(report, off + 2, off + 2 + len) === report[off + 2 + len];
  return { cmd, len, data, raw, ok };
}

// ---- LED blob ------------------------------------------------------------

/**
 * Serialise a custom-mode config into the blob the dock receives.
 * Byte for byte `ConfigParser.ParseFrameLedConfigToArray` via charger.py:
 * header is frameCount, period, brightness, mode, direction, colourCount —
 * note the *read-back* (cmd 20) order is transposed to mode, brightness,
 * period, direction, colourCount.
 *
 * @param {object} cfg {frameCount, period, brightness, mode, direction, colours: [[r,g,b],...], frames: [flat RGB triples per frame]}
 * @param {number|null} colourCount overrides colours.length (Flydigi's own
 *        presets disagree with their palette in both directions; the dock
 *        evidently does not use the byte to find frame data)
 * @returns {Uint8Array}
 */
export function serialiseBlob(cfg) {
  const frameCount = cfg.frameCount;
  if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > MAX_FRAMES) {
    throw new Error(
      `${frameCount} frames, and the frame count is one byte -- ` +
      `at most ${MAX_FRAMES} can be uploaded`);
  }
  const expected = frameCount * LED_COUNT * 3;
  const flat = cfg.framesFlat; // one flat Uint8Array or number[] of frameCount*LED_COUNT*3 bytes
  if (!flat || flat.length !== expected) {
    throw new Error(
      `frames hold ${flat ? flat.length : 0} bytes, expected ${expected} ` +
      `(${frameCount} frames × ${LED_COUNT} LEDs × 3)`);
  }
  const colours = cfg.colours || [];
  const colourCount = cfg.colourCount == null ? colours.length : cfg.colourCount;
  const out = new Uint8Array(6 + colours.length * 3 + expected);
  out[0] = frameCount & 0xff;
  out[1] = (cfg.period || 1) & 0xff;
  out[2] = (cfg.brightness == null ? 100 : cfg.brightness) & 0xff;
  out[3] = (cfg.mode == null ? MODE_CUSTOM : cfg.mode) & 0xff;
  out[4] = (cfg.direction || 0) & 0xff;
  out[5] = colourCount & 0xff;
  let o = 6;
  for (const c of colours) {
    out[o++] = c[0] & 0xff;
    out[o++] = c[1] & 0xff;
    out[o++] = c[2] & 0xff;
  }
  out.set(flat.subarray ? flat.subarray(0, expected) : flat, o);
  return out;
}

/**
 * Parse a read-back (cmd 20) reply. Transposed field order — read gives
 * mode, brightness, period, direction, colourCount; colours follow.
 *
 * Takes `parseReply`'s `data` (the payload, magic/cmd/len already stripped),
 * so the offsets are payload-relative and mirror fakeDock's `_readLed` body
 * byte for byte. charger.py indexes the *full* reply frame instead, where
 * mode sits at data[4]; payload[k] == frame[k + 4], so the two agree.
 *
 * @param {Uint8Array} payload reply `data` from parseReply
 */
export function parseLedConfig(payload) {
  const count = payload.length > 4 ? payload[4] : 0;
  const colours = [];
  if (count > 0 && count < 10) {
    for (let i = 0; i < count; i++) {
      colours.push([payload[5 + i * 3], payload[5 + i * 3 + 1], payload[5 + i * 3 + 2]]);
    }
  }
  return {
    mode: payload[0], brightness: payload[1], period: payload[2],
    direction: payload[3], colourCount: count, colours,
  };
}

// ---- reply parsers ---------------------------------------------------------
//
// All take `parseReply`'s `data` (the payload, magic/cmd/len stripped), so
// every offset below is payload-relative and mirrors fakeDock's response
// bodies byte for byte. charger.py indexes the *full* reply frame instead,
// where these fields sit four bytes later (payload[k] == frame[k + 4]);
// its `read_info`/`read_uid`/`read_nickname`/`parse_status` are the oracle.

/** "0.0.3.9" style firmware from two bytes of packed nibbles; null when unreported. */
export function formatFirmware(b0, b1) {
  if (!b0 && !b1) return null; // Flydigi reads an all-zero version as "not reported"
  return `${b0 >> 4}.${b0 & 0xf}.${b1 >> 4}.${b1 & 0xf}`;
}

/**
 * Heartbeat (cmd 1) reply: device type, firmware, the four switch states.
 * Offsets are `HeartBeatCommand.ParseAckData`'s, shifted payload-relative.
 * @param {Uint8Array} data reply `data` from parseReply
 */
export function parseHeartbeat(data) {
  return {
    deviceType: data[2],
    chipType: data[11] & 0xf,
    firmware: formatFirmware(data[12], data[13]),
    sleepWhenCharging: data[14] === 1,
    ledSync: data[15] === 1,
    closeWithSystem: data[16] === 1,
    showAnimation: data[17] === 1,
  };
}

/**
 * UID (cmd 4) reply: 13 bytes of hardware id as lowercase hex.
 * @param {Uint8Array} data reply `data` from parseReply
 */
export function parseUid(data) {
  let s = '';
  for (let i = 2; i < 15; i++) s += data[i].toString(16).padStart(2, '0');
  return s;
}

/**
 * Nickname (cmd 2) reply, or null when the dock has never been given one.
 *
 * Needs the reply's `len` byte as well, because Flydigi's own "there is a
 * name here" test is `len > 4` (the unset reply `5a a5 02 04 01 00 07` has
 * len 4), and an erased name starts with 0x00 or 0xff. The name itself is
 * `len - 4` bytes starting at payload[2]; Flydigi take one byte more, which
 * runs onto the checksum — OpenFlydigi corrects this and we do too.
 *
 * @param {Uint8Array} data reply `data` from parseReply
 * @param {number} len reply `len` from parseReply
 */
export function parseNickname(data, len) {
  if (len <= 4) return null;
  const raw = data.subarray(2, len - 2);
  if (!raw.length || raw[0] === 0x00 || raw[0] === 0xff) return null;
  return new TextDecoder().decode(raw).trim();
}

/**
 * Unsolicited status (cmd 239) reply: whether a pad is docked, and its
 * battery. Callers match on `reply.cmd === CMD.REPORT_STATUS` first — an ack
 * to any other command is not a status report.
 * @param {Uint8Array} data reply `data` from parseReply
 */
export function parseStatus(data) {
  return { docked: !!data[3], battery: data[4] };
}

/** Split a blob into upload packs of `PACK_BYTES`, true count, no padding pack. */
export function blobPacks(blob, packBytes = 50) {
  const packs = [];
  for (let i = 0; i < blob.length; i += packBytes) {
    packs.push(blob.subarray(i, Math.min(i + packBytes, blob.length)));
  }
  if (packs.length === 0) packs.push(new Uint8Array(0));
  return packs;
}

// ---- single-frame (live) writes, cmds 22/23 ---------------------------------
//
// The live-preview path Space Station's editor uses while you paint: one
// frame, written straight to the display, never stored. `WriteRgbConfig`
// (ChargerSdk) sends cmd 22 "start" then cmd 23 packs — the same pack shape
// as the 97/98 config upload, minus the config header. Verified against the
// SDK byte for byte; see README's protocol notes.

/**
 * Serialise one live frame the way `ConfigParser.ParseFrameLedColorToArray`
 * does: a hardcoded 0, the brightness byte, then RGB triples. For the dock's
 * 162 LEDs that is 488 bytes — 10 packs of 50.
 *
 * @param {number} brightness 0–255 (masked; the SDK casts to byte too)
 * @param {Array<[number,number,number]>} colors exactly LED_COUNT triples
 * @returns {Uint8Array} the frame blob
 */
export function singleFrameBlob(brightness, colors) {
  if (!Array.isArray(colors) || colors.length !== LED_COUNT) {
    throw new Error(
      `A live frame needs ${LED_COUNT} colours, got ${Array.isArray(colors) ? colors.length : 0}.`);
  }
  const out = new Uint8Array(2 + LED_COUNT * 3);
  out[0] = 0; // ParseFrameLedColorToArray's hardcoded lead byte
  out[1] = (brightness | 0) & 0xff;
  let o = 2;
  for (const c of colors) {
    out[o++] = c[0] & 0xff;
    out[o++] = c[1] & 0xff;
    out[o++] = c[2] & 0xff;
  }
  return out;
}

/**
 * Cmd 22 "start" payload: `[startIndex hi, startIndex lo, packs hi, packs lo]`
 * — four bytes, and unlike cmd 97's there is no `0A` literal at the front
 * (`CreateSimpleCommand(true, null)`, startIndex hardcoded to 0).
 *
 * @param {number} total pack count
 * @returns {Uint8Array}
 */
export function rgbStartPayload(total) {
  return Uint8Array.from([
    0x00, 0x00,
    (total >> 8) & 0xff, total & 0xff,
  ]);
}

/**
 * One upload pack's payload — the shape cmds 98 and 23 share:
 * `[total hi, total lo, index hi, index lo, size, chunk bytes]`.
 *
 * @param {number} total pack count
 * @param {number} index this pack's index
 * @param {Uint8Array} chunk the ≤50 data bytes
 * @returns {Uint8Array}
 */
export function packPayload(total, index, chunk) {
  const payload = new Uint8Array(5 + chunk.length);
  payload[0] = (total >> 8) & 0xff;
  payload[1] = total & 0xff;
  payload[2] = (index >> 8) & 0xff;
  payload[3] = index & 0xff;
  payload[4] = chunk.length;
  payload.set(chunk, 5);
  return payload;
}