/**
 * upload.js against the fake dock: the full sequence, the pack-count trap
 * Flydigi's own apps fall into, progress reporting, and both failure
 * messages. Run with `node --test`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DockLink } from '../web/js/hid.js';
import { CMD, LED_COUNT, serialiseBlob } from '../web/js/protocol.js';
import { configToBlob, uploadBlob } from '../web/js/upload.js';
import { patternConfig, REFERENCE_PATTERNS } from '../web/js/effects.js';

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

/** A 4-frame custom blob: 1950 bytes, the size that trips len//50+1. */
function fourFrameBlob() {
  const flat = new Uint8Array(4 * LED_COUNT * 3);
  for (let i = 0; i < flat.length; i++) flat[i] = (i * 7) & 0xff;
  return serialiseBlob({
    frameCount: 4, period: 20, brightness: 90, mode: 3, direction: 0,
    colours: [], framesFlat: flat,
  });
}

test('a full upload lands byte-identical in the dock', async () => {
  const link = await fakeLink();
  const blob = configToBlob(patternConfig(REFERENCE_PATTERNS[0]));
  await uploadBlob(link, blob);
  assert.deepEqual([...link.dock.ledBlob], [...blob]);
  assert.equal(link.dock.frameCount, 1, 'the dock reads the count from the bytes it got');
  assert.equal(link.dock.frames[0].length, LED_COUNT);
  assert.deepEqual(link.dock.frames[0][0], [0xff, 0xff, 0xff], 'LED 0 is white');
});

test('the advertised pack count is the count actually sent — the 1950-byte trap', async () => {
  const link = await fakeLink();
  const blob = fourFrameBlob();
  assert.equal(blob.length, 1950, 'the awkward size is reachable');
  assert.equal(Math.floor(blob.length / 50) + 1, 40, 'Flydigi would advertise 40');
  await uploadBlob(link, blob);
  assert.equal(link.dock.advertisedPacks, 39, 'we advertise the true count');
  assert.equal(link.dock.packs.length, 39, 'and send exactly that many');
  assert.deepEqual([...link.dock.ledBlob], [...blob], 'the blob still reassembles');
});

test('progress fires every eight packs and on the last one', async () => {
  const link = await fakeLink();
  const seen = [];
  await uploadBlob(link, fourFrameBlob(), { onProgress: (f) => seen.push(f) });
  // 39 packs: indices 0, 8, 16, 24, 32 plus the last (38)
  assert.deepEqual(seen, [1 / 39, 9 / 39, 17 / 39, 25 / 39, 33 / 39, 1]);
});

test('a pack that never acks aborts with its packet number, committing nothing', async () => {
  const link = await fakeLink();
  // the third pack (index 2) goes deaf, retries and all
  silence(link, CMD.WRITE_LED_PACK, (p) => ((p[2] << 8) | p[3]) === 2);
  await assert.rejects(
    uploadBlob(link, fourFrameBlob(), { packTimeout: 30 }),
    /stopped responding at packet 3 of 39\. Send the animation again\./,
  );
  assert.equal(link.dock.ledBlob.length, 0, 'a short write must not commit');
});

test('a start the dock ignores is reported as "did not accept the upload"', async () => {
  const link = await fakeLink();
  silence(link, CMD.WRITE_LED_START, () => true);
  await assert.rejects(
    uploadBlob(link, fourFrameBlob(), { startTimeout: 30 }),
    /did not accept the upload/,
  );
});

test('configToBlob flattens frames and refuses a mismatched stack', () => {
  const cfg = patternConfig(REFERENCE_PATTERNS[1]);
  const blob = configToBlob(cfg);
  assert.equal(blob.length, 6 + LED_COUNT * 3, 'one frame, no palette');
  assert.equal(blob[0], 1); // frameCount
  assert.equal(blob[3], 3); // mode: custom
  assert.throws(() => configToBlob({ ...cfg, frames: [] }), /declares 1 frames but holds 0/);
  assert.throws(
    () => configToBlob({ ...cfg, frames: [new Uint8Array(10)] }),
    /frame 0 holds 10 bytes/,
  );
});

test('the cycle pattern bakes to a real 39-pack upload', () => {
  const cfg = patternConfig(REFERENCE_PATTERNS.find((p) => p.id === 'cycle'));
  const blob = configToBlob(cfg);
  assert.equal(blob.length, 6 + 4 * LED_COUNT * 3, 'four frames, no palette');
  assert.equal(blob[0], 4, 'frameCount declared in the header');
  assert.equal(blob[3], 3, 'mode: custom');
  assert.equal(Math.ceil(blob.length / 50), 39, 'the true pack count, not Flydigi +1');
});

test('the stress pattern uploads end to end at 1,245 packs', async () => {
  const link = await fakeLink();
  const cfg = patternConfig(REFERENCE_PATTERNS.find((p) => p.id === 'stress'));
  const blob = configToBlob(cfg);
  // 6 header bytes + 128 frames × 486 = 62,214 → 1,245 packs of 50 bytes
  assert.equal(blob.length, 6 + 128 * LED_COUNT * 3);
  assert.equal(Math.ceil(blob.length / 50), 1245);
  await uploadBlob(link, blob);
  // The fake dock only commits when the received pack count matches what
  // the start packet advertised — so this proves every pack arrived.
  assert.equal(link.dock.packs.length, 1245);
  assert.deepEqual([...link.dock.ledBlob], [...blob], 'the committed blob matches byte for byte');
});

test('a blob whose declared sizes disagree never reaches the wire', async () => {
  const link = await fakeLink();
  const bad = new Uint8Array(16); // declares 10 frames, holds 10 bytes of data
  bad[0] = 10;
  await assert.rejects(uploadBlob(link, bad), /declares 10 frames/);
  assert.equal(link.log.filter((e) => e.dir === 'tx').length, 0, 'nothing was sent');
});