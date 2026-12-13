/**
 * liveState.js: the blob→read-back transposition, the config comparison that
 * invalidates playback estimates, and the frame estimate itself. Pure logic
 * — no timers, no I/O, no DOM.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  PERIOD_UNIT_MS, expectedFromBlob, configMatches, LiveState,
} from '../web/js/liveState.js';
import { serialiseBlob, parseLedConfig, LED_COUNT } from '../web/js/protocol.js';

const colours = [[255, 0, 0], [0, 255, 0]];

function blobWith(overrides = {}) {
  return serialiseBlob({
    frameCount: 2, period: 20, brightness: 100, mode: 3, direction: 0,
    colours,
    framesFlat: new Uint8Array(2 * LED_COUNT * 3),
    ...overrides,
  });
}

// ---- expectedFromBlob / configMatches ------------------------------------------

test('expectedFromBlob transposes the write order into the read-back spelling', () => {
  const expected = expectedFromBlob(blobWith());
  assert.equal(expected.frameCount, 2);
  assert.equal(expected.period, 20);
  assert.equal(expected.brightness, 100);
  assert.equal(expected.mode, 3);
  assert.equal(expected.direction, 0);
  assert.equal(expected.colourCount, 2);
  assert.deepEqual(expected.colours, colours);
});

test('a blob and its cmd 20 read-back agree field for field', () => {
  const expected = expectedFromBlob(blobWith());
  // cmd 20's payload spelling: mode, brightness, period, direction, count, colours…
  const payload = new Uint8Array([
    expected.mode, expected.brightness, expected.period, expected.direction,
    expected.colourCount, ...colours.flat(),
  ]);
  assert.ok(configMatches(expected, parseLedConfig(payload)));
});

test('configMatches refuses any field that drifted', () => {
  const expected = expectedFromBlob(blobWith());
  const base = {
    mode: 3, brightness: 100, period: 20, direction: 0, colourCount: 2, colours,
  };
  assert.ok(configMatches(expected, { ...base }));
  for (const field of ['mode', 'brightness', 'period', 'direction', 'colourCount']) {
    assert.ok(!configMatches(expected, { ...base, [field]: base[field] + 1 }), field);
  }
  assert.ok(!configMatches(expected, { ...base, colours: [[255, 0, 0], [0, 0, 255]] }));
  assert.ok(!configMatches(null, base));
  assert.ok(!configMatches(expected, null));
});

// ---- LiveState ------------------------------------------------------------------

test('a fresh LiveState knows nothing', () => {
  const s = new LiveState().snapshot(1000);
  assert.equal(s.kind, 'none');
  assert.match(s.detail, /read-back/i);
});

test('with no upload, a polled config still shows in the detail line', () => {
  const live = new LiveState();
  const s = live.poll(
    { mode: 1, brightness: 50, period: 5, direction: 1, colourCount: 0, colours: [] },
    500,
  );
  assert.equal(s.kind, 'none');
  assert.match(s.detail, /mode 1/);
});

test("after an upload, the frame estimate ticks at the dock's period", () => {
  const live = new LiveState();
  const t0 = 1_000_000;
  live.recordUpload({ label: 'cycle', blob: blobWith(), startedAt: t0 });
  const frameMs = 20 * PERIOD_UNIT_MS; // period 20 → 400 ms per frame
  assert.equal(live.snapshot(t0).frame, 0);
  assert.equal(live.snapshot(t0 + frameMs).frame, 1);
  assert.equal(live.snapshot(t0 + 2.5 * frameMs).frame, 0); // wraps at frameCount
  assert.equal(live.snapshot(t0 - 5000).frame, 0);        // clock-skew guard
});

test('the estimate is withdrawn when the dock reports something else', () => {
  const live = new LiveState();
  live.recordUpload({ label: 'cycle', blob: blobWith(), startedAt: 0 });
  const good = { mode: 3, brightness: 100, period: 20, direction: 0, colourCount: 2, colours };
  assert.equal(live.poll(good, 10_000).kind, 'known');
  const s = live.poll({ ...good, period: 200 }, 11_000);
  assert.equal(s.kind, 'changed');
  assert.match(s.text, /changed/i);
  assert.equal(s.frame, undefined);
});

test('invalidate marks the dock disconnected and forgets the record', () => {
  const live = new LiveState();
  live.recordUpload({ label: 'cycle', blob: blobWith(), startedAt: 0 });
  live.invalidate();
  const s = live.snapshot(999);
  assert.equal(s.kind, 'disconnected');
  assert.match(s.text, /disconnect/i);
  // …and a later upload starts fresh
  const oneFrame = new Uint8Array(1 * LED_COUNT * 3);
  live.recordUpload({ label: 'gamma', blob: serialiseBlob({
    frameCount: 1, period: 20, brightness: 100, mode: 3, direction: 0,
    colours, framesFlat: oneFrame,
  }), startedAt: 1000 });
  assert.equal(live.snapshot(1000).kind, 'known');
});

test('reset clears the disconnect flag and the stale record on reconnect', () => {
  const live = new LiveState();
  live.recordUpload({ label: 'cycle', blob: blobWith(), startedAt: 0 });
  live.invalidate();
  assert.equal(live.snapshot(10).kind, 'disconnected');
  live.reset();
  // Back to a clean slate: connected, but nothing uploaded this session yet.
  const s = live.snapshot(10);
  assert.equal(s.kind, 'none');
  assert.equal(s.frame, undefined);
  assert.equal(live.record, null);
  assert.equal(live.lastLed, null);
  assert.equal(live.disconnected, false);
});