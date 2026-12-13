/**
 * The live single-frame write (cmds 22/23, `WriteRgbConfig`): the payload
 * builders byte for byte, the full 11-send ritual against the fake dock,
 * non-persistence (a live frame never touches the stored config), and both
 * failure messages. Run with `node --test`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DockLink } from '../web/js/hid.js';
import { CMD, LED_COUNT, singleFrameBlob, rgbStartPayload, packPayload } from '../web/js/protocol.js';
import { writeRgbFrame } from '../web/js/upload.js';

async function fakeLink() {
  const link = new DockLink({ fake: true });
  await link.connect();
  return link;
}

/** Wrap the fake's transport so packs the predicate rejects go unanswered,
 *  as a stalled dock would — across retries too, since a retry resends the
 *  same pack. `match` sees the payload (magic/cmd/len stripped). */
function silence(link, cmd, match) {
  const orig = link.dock.send.bind(link.dock);
  link.dock.send = (report) => {
    const off = report[0] === 0x00 && report[1] === 0x5a && report[2] === 0xa5 ? 1 : 0;
    const replies = orig(report);
    if (replies.length && report[off + 2] === cmd && match(report.subarray(off + 4))) return [];
    return replies;
  };
}

/** A deterministic live frame: brightness 0x80, every LED [0x11,0x22,0x33].
 *  488 bytes → 10 packs of 50 (nine full, one 38). */
function liveFrame() {
  const colors = Array.from({ length: LED_COUNT }, () => [0x11, 0x22, 0x33]);
  return singleFrameBlob(0x80, colors);
}

// -- payload builders ---------------------------------------------------------

test('singleFrameBlob is [0, brightness, r,g,b ×162] — 488 bytes', () => {
  const blob = liveFrame();
  assert.equal(blob.length, 2 + LED_COUNT * 3, 'the hardcoded-0 + brightness + triples');
  assert.equal(blob[0], 0x00, 'ParseFrameLedColorToArray hardcodes a leading zero');
  assert.equal(blob[1], 0x80, 'the brightness byte');
  assert.equal(blob[2], 0x11);
  assert.equal(blob[3], 0x22);
  assert.equal(blob[4], 0x33);
  assert.equal(blob[blob.length - 3], 0x11, 'the last triple lands flush at the end');
  assert.equal(blob[blob.length - 1], 0x33);
});

test('singleFrameBlob rejects a stack that is not 162 colours', () => {
  assert.throws(
    () => singleFrameBlob(0x80, [[1, 2, 3]]),
    /needs 162 colours, got 1/,
  );
  assert.throws(() => singleFrameBlob(0x80, 'nope'), /needs 162 colours/);
});

test('rgbStartPayload is four bytes with no 0A literal and startIndex 0', () => {
  // Cmd 97 opens with a literal 0A; cmd 22 does not — its payload[0] is the
  // high byte of startIndex, hardcoded to 0.
  const p = rgbStartPayload(10);
  assert.deepEqual([...p], [0x00, 0x00, 0x00, 0x0a], 'startIdx=0, packCount=10');
  assert.equal(p[0], 0x00, 'position 0 is never the 0A marker');
});

test('packPayload mirrors the cmd 98 shape: total, index, size, chunk', () => {
  const chunk = Uint8Array.from([9, 8, 7]);
  const p = packPayload(10, 2, chunk);
  assert.deepEqual([...p.subarray(0, 5)], [0x00, 0x0a, 0x00, 0x02, 0x03],
    'totalHi totalLo idxHi idxLo size');
  assert.deepEqual([...p.subarray(5)], [9, 8, 7], 'the chunk follows');
});

// -- the wire ritual ----------------------------------------------------------

test('the start goes out unpadded, in bare 5A A5 framing, with no 0A', async () => {
  const link = await fakeLink();
  await writeRgbFrame(link, liveFrame(), { packTimeout: 30 });
  const tx = link.log.filter((e) => e.dir === 'tx');
  // Variant B, cmd 22 (0x16), n=6, payload 00 00 00 0A, crc over [cmd,payload)
  // = 0x16+0x06+0x00+0x00+0x00+0x0A = 0x26. Nine bytes — not padded to 32/64.
  assert.equal(tx[0].hex, '5A A5 16 06 00 00 00 0A 26', 'the cmd 22 start, byte for byte');
  assert.equal(tx[0].note, 'rgb start');
});

test('a full live frame lands byte-identical and stays display-only', async () => {
  const link = await fakeLink();
  const blob = liveFrame();
  const before = { ...link.dock.led };
  await writeRgbFrame(link, blob);

  assert.deepEqual([...link.dock.rgbBlob], [...blob], 'the frame reassembles exactly');
  assert.equal(link.dock.rgbAdvertisedPacks, null, 'the start is consumed on commit');
  const live = link.dock.liveFrame;
  assert.equal(live.brightness, 0x80);
  assert.equal(live.colours.length, LED_COUNT);
  assert.deepEqual(live.colours[0], [0x11, 0x22, 0x33]);
  assert.deepEqual(live.colours[LED_COUNT - 1], [0x11, 0x22, 0x33]);

  // Non-persistence: the stored config is untouched.
  assert.equal(link.dock.ledBlob.length, 0, 'a live write never fills the config blob');
  assert.deepEqual({ ...link.dock.led }, before, 'the stored config is unchanged');
});

test('the pack reports are padded to 64 bytes and there are ten of them', async () => {
  const link = await fakeLink();
  await writeRgbFrame(link, liveFrame(), { packTimeout: 30 });
  const tx = link.log.filter((e) => e.dir === 'tx');
  // 1 start + 10 packs.
  assert.equal(tx.length, 11, 'one start, ten packs');
  for (const entry of tx.slice(1)) {
    assert.equal(entry.hex.split(' ').length, 64, 'every pack rides a 64-byte report');
  }
  assert.equal(link.dock.rgbPacks.length, 10);
});

// -- failure modes ------------------------------------------------------------

test('a pack that never acks aborts with its packet number, committing nothing', async () => {
  const link = await fakeLink();
  silence(link, CMD.WRITE_RGB_PACK, (p) => ((p[2] << 8) | p[3]) === 2);
  await assert.rejects(
    writeRgbFrame(link, liveFrame(), { packTimeout: 30 }),
    /stopped responding at packet 3 of 10\. Send the frame again\./,
  );
  assert.equal(link.dock.rgbBlob.length, 0, 'a short live write must not commit');
  assert.equal(link.dock.ledBlob.length, 0, 'and never touch the config blob');
});

test('a start the dock ignores is reported as "did not accept the frame"', async () => {
  const link = await fakeLink();
  silence(link, CMD.WRITE_RGB_START, () => true);
  await assert.rejects(
    writeRgbFrame(link, liveFrame(), { startTimeout: 30 }),
    /did not accept the frame/,
  );
});

test('a malformed blob never reaches the wire', async () => {
  const link = await fakeLink();
  // Wrong lead byte.
  await assert.rejects(
    writeRgbFrame(link, Uint8Array.from([1, 2, 3, 4, 5])),
    /hardcodes 0 there/,
  );
  // Data not a multiple of three.
  await assert.rejects(
    writeRgbFrame(link, Uint8Array.from([0, 0x80, 1, 2, 3, 4])),
    /RGB triples for 1–162 LEDs only/,
  );
  assert.equal(link.log.filter((e) => e.dir === 'tx').length, 0, 'nothing was sent');
});