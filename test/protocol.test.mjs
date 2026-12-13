// Protocol-level tests: framing, reply parsers, blob serialisation, upload
// packing, and the fake dock's behaviour. Vectors cross-checked against
// OpenFlydigi's test_charger.py (MIT © 2026 Mikalai Kaliaha); the frames
// marked "captured" are quoted from its suite — they came off real hardware.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CMD, MAGIC1, MAGIC2, LED_COUNT, MAX_FRAMES,
  frameBytes, packCount, checksum, buildPacket, parseReply,
  serialiseBlob, blobPacks, parseLedConfig,
  formatFirmware, parseHeartbeat, parseUid, parseNickname, parseStatus,
} from '../web/js/protocol.js';
import { FakeDock, FAKE_UID, parseFirmware } from '../web/js/fakeDock.js';

const bytesFromHex = (s) =>
  Uint8Array.from(s.replace(/\s+/g, '').match(/../g), (h) => parseInt(h, 16));
const hexOf = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');

// ---- framing: buildPacket ---------------------------------------------------

test('a heartbeat command is the packet Flydigi builds', () => {
  // The first six bytes are quoted from a heartbeat the real dock answered.
  const pkt = buildPacket(CMD.HEARTBEAT, [], true, 32);
  assert.equal(pkt.length, 32);
  assert.equal(hexOf(pkt.slice(0, 6)), '005aa5010203');
  assert.equal(pkt[0], 0, 'report id is 0, not the pad\'s 3');
  assert.equal(pkt[3], CMD.HEARTBEAT);
  assert.equal(pkt[4], 2, 'length counts cmd and itself');
  assert.equal(pkt[5], checksum(pkt, 3, 5));
});

test('a switch write puts its checksum one byte along', () => {
  // Quoted: 00 5a a5 12 03 01 16 — cmd 18 (LED sync), one payload byte.
  const flag = buildPacket(CMD.LED_SYNC, Uint8Array.from([0x01]), true, 0);
  assert.equal(hexOf(flag.slice(0, 7)), '005aa512030116');
  assert.equal(flag[3 + flag[4]], flag[6], 'checksum sits at 3 + length');
});

test('a pack command is 64 bytes with its checksum at the end', () => {
  const pack = Uint8Array.from(Array.from({ length: 50 }, (_, i) => i));
  const head = Uint8Array.from([0, 10, 0, 3, 50]); // total, index, size
  const packet = buildPacket(CMD.WRITE_LED_PACK,
    Uint8Array.from([...head, ...pack]), true, 64);
  assert.equal(packet.length, 64);
  assert.equal(packet[4], 57, 'length byte = 2 + payload (5 header + 50 data)');
  assert.deepEqual([...packet.slice(10, 60)], [...pack], 'data starts at 10');
  assert.equal(packet[60], checksum(packet, 3, 60));
});

// ---- framing: parseReply ----------------------------------------------------

test('parseReply returns null for anything that is not a reply', () => {
  assert.equal(parseReply(Uint8Array.from([1, 2, 3, 4, 5])), null);
  assert.equal(parseReply(new Uint8Array(3)), null, 'too short to judge');
  // A leading 0x00 that is NOT followed by the magic must not be stripped —
  // a real packet could otherwise be misread.
  assert.equal(parseReply(Uint8Array.from([0, 1, 2, 3, 4])), null);
});

test('parseReply strips a leading report-id byte when the magic follows', () => {
  const r = parseReply(Uint8Array.from([0x00, MAGIC1, MAGIC2, 1, 2, 3]));
  assert.ok(r, 'parses');
  assert.equal(r.cmd, 1);
  assert.equal(r.len, 2);
  assert.equal(r.data.length, 0);
  assert.ok(r.ok, 'checksum over [cmd, payload) verifies');
});

test('parseReply clamps a payload that claims more than arrived', () => {
  // len says 10 (8 payload bytes) but only 3 arrived; checksum position is
  // past the end, so `ok` is false — callers log it, never enforce it.
  const r = parseReply(Uint8Array.from([MAGIC1, MAGIC2, 1, 10, 7, 7, 7]));
  assert.ok(r);
  assert.equal(r.data.length, 3, 'clamped to what arrived');
  assert.equal(r.ok, false);
});

// ---- reply parsers ------------------------------------------------------------

test('the heartbeat reply a real dock gave decodes field by field', () => {
  // Captured from hardware, quoted from OpenFlydigi's suite. 29 bytes:
  // 5a a5 | cmd 01 | len 14 | 18 payload bytes | checksum 0d at [2 + len].
  const reply = bytesFromHex('5aa50114010000cdab52efe7bc0658010039010101000d');
  assert.equal(reply[2 + reply[3]], checksum(reply, 2, 2 + reply[3]),
    'reply checksum sits at 2 + length');

  const r = parseReply(reply);
  assert.ok(r && r.cmd === CMD.HEARTBEAT);
  assert.equal(r.len, 0x14);
  assert.equal(r.data.length, 18);
  assert.ok(r.ok, 'the captured checksum verifies');

  const hb = parseHeartbeat(r.data);
  assert.equal(hb.deviceType, 0);
  assert.equal(hb.chipType, 1);
  assert.equal(hb.firmware, '0.0.3.9');
  assert.equal(hb.sleepWhenCharging, true);
  assert.equal(hb.ledSync, true);
  assert.equal(hb.closeWithSystem, true);
  assert.equal(hb.showAnimation, false);
});

test('an all-zero firmware reads as not reported, a real one parses', () => {
  assert.equal(formatFirmware(0x00, 0x00), null);
  assert.equal(formatFirmware(0x12, 0x34), '1.2.3.4');

  const mute = new FakeDock({ firmware: [0x00, 0x00] });
  const [reply] = mute.send(buildPacket(CMD.HEARTBEAT));
  assert.equal(parseHeartbeat(parseReply(reply).data).firmware, null);

  const named = new FakeDock({ firmware: '0.0.3.9' });
  const [hb] = named.send(buildPacket(CMD.HEARTBEAT));
  assert.equal(parseHeartbeat(parseReply(hb).data).firmware, '0.0.3.9');
});

test('parseFirmware packs nibbles and refuses garbage', () => {
  assert.deepEqual([...parseFirmware('0.0.3.9')], [0x00, 0x39]);
  assert.deepEqual([...parseFirmware([0x12, 0x34])], [0x12, 0x34], 'passthrough');
  assert.deepEqual([...parseFirmware('16.0.0.0')], [0, 0], 'nibbles over 15');
  assert.deepEqual([...parseFirmware('1.2')], [0, 0], 'not four parts');
});

test('uid is 13 bytes of lowercase hex', () => {
  const dock = new FakeDock();
  const [reply] = dock.send(buildPacket(CMD.READ_UID));
  assert.equal(parseUid(parseReply(reply).data), '1960f0f1f2cdab52efe7bc0658');
  assert.equal(hexOf(FAKE_UID), '1960f0f1f2cdab52efe7bc0658');
});

test('an unset nickname reads as null; a set one comes back whole', () => {
  const dock = new FakeDock();
  const [reply] = dock.send(buildPacket(CMD.READ_NICKNAME));
  const r = parseReply(reply);
  assert.equal(r.len, 4, 'the unset reply is the captured 5a a5 02 04 01 00 07');
  assert.equal(parseNickname(r.data, r.len), null, 'len <= 4 gate');

  // charger.py reproduces Flydigi's slice, which runs one byte past the name
  // onto the checksum and so returns a prefix; OpenFlydigi corrects it and we
  // do too — the full name comes back.
  const named = new FakeDock({ nickname: 'desk' });
  const [namedReply] = named.send(buildPacket(CMD.READ_NICKNAME));
  const nr = parseReply(namedReply);
  assert.equal(parseNickname(nr.data, nr.len), 'desk');
});

test('an erased nickname (leading 0x00 or 0xff) reads as null', () => {
  // len 7 -> raw = payload[2..5), three bytes; the first decides.
  const mk = (first) => parseNickname(
    Uint8Array.from([0x01, 0x00, first, 0x42, 0x43]), 7);
  assert.equal(mk(0x00), null);
  assert.equal(mk(0xff), null);
  assert.equal(mk(0x41), 'ABC', 'a real first byte decodes');
});

test('the status report is told apart from an ack by its command byte', () => {
  // Captured: 5a a5 ef 08 | 01 00 39 00 01 00 | 32 — not docked, battery 1.
  const captured = bytesFromHex('5aa5ef0801003900010032');
  const r = parseReply(captured);
  assert.equal(r.cmd, CMD.REPORT_STATUS);
  assert.deepEqual(parseStatus(r.data), { docked: false, battery: 1 });

  // A heartbeat ack is not a status report — callers must match on cmd first
  // (charger.py's parse_status refuses anything but 0xef; ours leaves the
  // match to the caller, so this asserts the discriminator works).
  const ack = parseReply(bytesFromHex('5aa5010203'));
  assert.equal(ack.cmd, CMD.HEARTBEAT);
  assert.notEqual(ack.cmd, CMD.REPORT_STATUS);
});

// ---- LED blob: geometry and limits ---------------------------------------------

test('a blob is a 6-byte header plus frameCount × 162 × 3 bytes', () => {
  assert.equal(LED_COUNT, 162);
  assert.equal(frameBytes(1), 6 + 486);
  assert.equal(frameBytes(4), 1950);
  assert.equal(frameBytes(MAX_FRAMES), 6 + 255 * 486, 'the 255-frame ceiling');
});

test('packCount is the true count, not Flydigi\'s len/50+1', () => {
  assert.equal(packCount(50), 1);
  assert.equal(packCount(51), 2);
  assert.equal(packCount(100), 2, 'an exact multiple gets no padding pack');
  assert.equal(packCount(1950), 39, 'the 4-frame blob');
});

test('blobPacks splits into 50-byte packs, the last one short', () => {
  const blob = new Uint8Array(1950).fill(0xab);
  const packs = blobPacks(blob);
  assert.equal(packs.length, 39);
  assert.ok(packs.every((p) => p.length === 50));
  assert.equal(packs[38].length, 50);

  const ragged = blobPacks(new Uint8Array(55));
  assert.equal(ragged.length, 2, '55 bytes is two packs');
  assert.equal(ragged[1].length, 5, 'sent short, not padded to 50');
});

// ---- LED blob: serialiseBlob and parseLedConfig --------------------------------

const PULSE = 9; // charger.py's MODE_PULSE; the mode a dock ships with

test('serialiseBlob puts frame count first, then period, brightness, mode', () => {
  // The write order (charger.py's test): frameCount, then period, then
  // brightness, then mode — transposed from the read-back order below.
  const blob = serialiseBlob({
    frameCount: 1, period: 2, brightness: 50, mode: PULSE, direction: 0,
    colours: [[0, 116, 255]], framesFlat: new Uint8Array(486).fill(7),
  });
  assert.equal(blob.length, 6 + 3 + 486);
  assert.equal(blob[0], 1, 'frame count first');
  assert.deepEqual([...blob.slice(1, 5)], [2, 50, PULSE, 0],
    'then period, brightness, mode, direction');
  assert.equal(blob[5], 1, 'colour count');
  assert.deepEqual([...blob.slice(6, 9)], [0, 116, 255]);
  assert.ok(blob.slice(9).every((b) => b === 7), 'frames follow the colours');
});

test('serialiseBlob refuses what the dock cannot take', () => {
  const ok = { period: 2, brightness: 50, mode: 3, direction: 0, colours: [] };
  assert.throws(() => serialiseBlob({ ...ok, frameCount: 0, framesFlat: new Uint8Array(0) }),
    /one byte/, 'zero frames');
  assert.throws(() => serialiseBlob({ ...ok, frameCount: 256, framesFlat: new Uint8Array(256 * 486) }),
    /one byte/, '256 frames');
  assert.throws(
    () => serialiseBlob({ ...ok, frameCount: 1, framesFlat: new Uint8Array(485) }),
    /162/, 'a short frame names the LED count');
  // 255 frames is the most the dock takes — one byte of header, no more.
  const max = serialiseBlob({ ...ok, frameCount: 255, framesFlat: new Uint8Array(255 * 486) });
  assert.equal(max.length, 6 + 255 * 486);
});

test('the read-back order is transposed from the write order', () => {
  // A dock ships with pulse mode, brightness 50, period 2, one blue colour.
  const dock = new FakeDock();
  const [reply] = dock.send(buildPacket(CMD.READ_LED));
  const cfg = parseLedConfig(parseReply(reply).data);
  assert.equal(cfg.mode, PULSE);
  assert.equal(cfg.brightness, 50);
  assert.equal(cfg.period, 2);
  assert.equal(cfg.direction, 0);
  assert.equal(cfg.colourCount, 1);
  assert.deepEqual(cfg.colours, [[0, 116, 255]]);

  // Serialising that same config back puts the fields in the write order —
  // getting the two backwards is silent, which is why both are tested.
  const blob = serialiseBlob({
    frameCount: 1, period: cfg.period, brightness: cfg.brightness,
    mode: cfg.mode, direction: cfg.direction, colours: cfg.colours,
    framesFlat: new Uint8Array(486),
  });
  assert.deepEqual([...blob.slice(1, 4)], [cfg.period, cfg.brightness, cfg.mode],
    '(period, brightness, mode) == (2, 50, 9)');
});

// ---- FakeDock: transport behaviour ---------------------------------------------

test('a bad checksum draws no reply at all, and is counted', () => {
  const dock = new FakeDock();
  const corrupted = buildPacket(CMD.HEARTBEAT, [], true, 32);
  corrupted[5] ^= 0xff; // the heartbeat's own checksum byte
  assert.deepEqual(dock.send(corrupted), [], 'silence, not an error reply');
  assert.equal(dock.badChecksums, 1);
  assert.ok(dock.send(buildPacket(CMD.HEARTBEAT, [], true, 32)).length,
    'a good one still answers');
});

test('an unknown command is recorded and draws nothing', () => {
  const dock = new FakeDock();
  assert.deepEqual(dock.send(buildPacket(99)), []);
  assert.deepEqual(dock.unanswered, [99]);
});

test('a heartbeat draws the reply, then the status report that follows it', () => {
  const dock = new FakeDock();
  const replies = dock.send(buildPacket(CMD.HEARTBEAT, [], true, 32));
  assert.equal(replies.length, 2, 'the real dock sends one about once a second');
  assert.equal(replies[0][2], CMD.HEARTBEAT);
  assert.equal(replies[1][2], CMD.REPORT_STATUS);
});

test('a switch write takes effect and reads back through the heartbeat', () => {
  const dock = new FakeDock();
  dock.send(buildPacket(CMD.LED_SYNC, Uint8Array.from([0])));
  assert.equal(dock.settings[CMD.LED_SYNC], false);
  const [hb] = dock.send(buildPacket(CMD.HEARTBEAT, [], true, 32));
  assert.equal(parseHeartbeat(parseReply(hb).data).ledSync, false);
});

// ---- the upload flow, end to end ---------------------------------------------------

/**
 * Drive the real sequence: drain is the caller's job (there is nothing to
 * drain on the fake); the 97-start advertises the pack count, then the packs
 * go back-to-back. `skipLast` drops the final N packs to simulate an
 * interrupted upload.
 */
function upload(dock, blob, { skipLast = 0 } = {}) {
  const packs = blobPacks(blob);
  const start = buildPacket(CMD.WRITE_LED_START, Uint8Array.from([
    10, 0, 0, (packs.length >> 8) & 0xff, packs.length & 0xff,
  ]), true, 32);
  const ack = dock.send(start);
  assert.equal(ack.length, 1, 'the start draws a single ack');
  assert.equal(ack[0][2], CMD.WRITE_LED_START);

  const sent = packs.length - skipLast;
  for (let i = 0; i < sent; i++) {
    const head = Uint8Array.from([
      (blob.length >> 8) & 0xff, blob.length & 0xff,
      (i >> 8) & 0xff, i & 0xff, packs[i].length,
    ]);
    const replies = dock.send(buildPacket(CMD.WRITE_LED_PACK,
      Uint8Array.from([...head, ...packs[i]]), true, 64));
    assert.equal(replies.length, 1, `pack ${i + 1} acks once`);
  }
  return sent;
}

test('the start gate refuses anything that is not the literal 10', () => {
  const dock = new FakeDock();
  const bad = buildPacket(CMD.WRITE_LED_START,
    Uint8Array.from([9, 0, 0, 0, 1]), true, 32);
  assert.deepEqual(dock.send(bad), [], 'the dock ignores a malformed start');
  assert.equal(dock.advertisedPacks, null);
});

test('a full upload commits exactly the bytes received, in order', () => {
  const dock = new FakeDock();
  // 4 frames, no colours: 6 + 4×486 = 1950 bytes, which is 39 packs.
  const framesFlat = new Uint8Array(4 * 486);
  for (let f = 0; f < 4; f++) framesFlat.fill(f + 1, f * 486, (f + 1) * 486);
  const blob = serialiseBlob({
    frameCount: 4, period: 3, brightness: 77, mode: 6, direction: 1,
    colours: [], framesFlat,
  });
  assert.equal(blob.length, 1950);
  assert.equal(upload(dock, blob), 39);

  assert.equal(dock.ledBlob.length, blob.length);
  assert.deepEqual([...dock.ledBlob], [...blob], 'byte for byte');
  assert.equal(dock.frameCount, 4, 'read out of the received bytes');
  // The commit transposes the header back to read order — the write order
  // (period, brightness, mode) must not leak through.
  assert.equal(dock.led.mode, 6);
  assert.equal(dock.led.brightness, 77);
  assert.equal(dock.led.period, 3);
  assert.equal(dock.led.direction, 1);
  assert.deepEqual(dock.led.colours, []);
  assert.equal(dock.frames.length, 4);
  assert.deepEqual(dock.frames[3][0], [4, 4, 4], 'the last frame kept its fill');
});

test('a short write commits nothing — the dock keeps the old blob', () => {
  const dock = new FakeDock();
  const first = serialiseBlob({
    frameCount: 2, period: 2, brightness: 50, mode: 1, direction: 0,
    colours: [[0, 0, 0]], framesFlat: new Uint8Array(2 * 486).fill(0x9e),
  });
  upload(dock, first);
  const committed = dock.ledBlob.slice();

  // A second upload that dies after a few packs: the fake commits only when
  // the packs received match the advertised count, so the old blob survives
  // whole — the way a real dock shows the previous animation in fragments
  // rather than garbage.
  const partial = serialiseBlob({
    frameCount: 1, period: 2, brightness: 50, mode: 3, direction: 0,
    colours: [[0, 0, 0]], framesFlat: new Uint8Array(486).fill(0x11),
  });
  upload(dock, partial, { skipLast: 5 });
  assert.equal(dock.advertisedPacks, blobPacks(partial).length,
    'the start still advertised the full count');
  assert.deepEqual([...dock.ledBlob], [...committed], 'no commit, old blob intact');
  assert.equal(dock.frameCount, 2, 'still the old frame count');
});