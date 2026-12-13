/**
 * effects.js: the captured reference palettes must total exactly 162 LEDs,
 * bake to valid frames, and the .flyglow importer must accept the fixture
 * shape and refuse everything else with a named reason.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

import {
  PATTERN_GAMMA,
  PATTERN_CURVE,
  REFERENCE_PATTERNS,
  expandRuns,
  patternConfig,
  presetToConfig,
  cycleFrame,
  STRESS_FRAMES,
} from '../web/js/effects.js';

const LED_COUNT = 162;

test('both reference palettes total exactly 162 LEDs', () => {
  for (const runs of [PATTERN_GAMMA, PATTERN_CURVE]) {
    const total = runs.reduce((sum, [, count]) => sum + count, 0);
    assert.equal(total, LED_COUNT);
    const frame = expandRuns(runs);
    assert.equal(frame.length, LED_COUNT * 3);
  }
});

test('the gamma pattern starts and ends where the fixture does', () => {
  const frame = expandRuns(PATTERN_GAMMA);
  assert.deepEqual([...frame.slice(0, 3)], [0xff, 0xff, 0xff], 'LED 0 is white');
  const last = [...frame.slice(-3)];
  assert.deepEqual(last, [0xde, 0xde, 0xde], 'the final LED is the ramp end');
});

test('expandRuns rejects a palette that misses the count', () => {
  assert.throws(() => expandRuns([['ffffff', 10], ['000000', 10]]), /cover 20 LEDs/);
});

test('patternConfig bakes a wire-ready one-frame config', () => {
  const config = patternConfig(REFERENCE_PATTERNS[0]);
  assert.equal(config.frameCount, 1);
  assert.equal(config.period, 200);
  assert.equal(config.brightness, 100);
  assert.equal(config.mode, 3);
  assert.equal(config.direction, 0);
  assert.deepEqual(config.colours, []);
  assert.equal(config.frames.length, 1);
  assert.equal(config.frames[0].length, LED_COUNT * 3);
});

test('the cycle pattern is four frames of a moving dot', () => {
  const pattern = REFERENCE_PATTERNS.find((p) => p.id === 'cycle');
  assert.ok(pattern, 'the cycle pattern is registered');
  assert.equal(pattern.frames.length, 4);
  const expectedPositions = [20, 60, 101, 141];
  pattern.frames.forEach((frame, i) => {
    assert.equal(frame.length, LED_COUNT * 3);
    // exactly one white LED per frame, at the sweep position
    const whites = [];
    for (let led = 0; led < LED_COUNT; led++) {
      const [r, g, b] = frame.slice(led * 3, led * 3 + 3);
      if (r === 0xff && g === 0xff && b === 0xff) whites.push(led);
    }
    assert.deepEqual(whites, [expectedPositions[i]], `frame ${i} has one white LED`);
    // everything else is the dim base, never fully black or fully white
    assert.equal(frame[0], 0x10, 'the base is dim');
  });
  // the exported builder agrees with the registered frames
  for (let i = 0; i < 4; i++) {
    assert.deepEqual([...cycleFrame(i)], [...pattern.frames[i]]);
  }
  // and the dot never leaves the wedge
  for (const pos of expectedPositions) {
    assert.ok(pos >= 0 && pos < LED_COUNT);
  }
});

test('patternConfig carries a multi-frame pattern through', () => {
  const config = patternConfig(REFERENCE_PATTERNS.find((p) => p.id === 'cycle'));
  assert.equal(config.frameCount, 4);
  assert.equal(config.frames.length, 4);
  assert.equal(config.period, 20, 'the cycle test ticks at 400 ms per frame');
  assert.equal(config.mode, 3);
  assert.equal(config.frames[0].length, LED_COUNT * 3);
});

test('the stress pattern is the cycle sweep stretched to 128 frames', () => {
  const pattern = REFERENCE_PATTERNS.find((p) => p.id === 'stress');
  assert.ok(pattern, 'the stress pattern is registered');
  assert.equal(pattern.frames.length, STRESS_FRAMES);
  assert.equal(STRESS_FRAMES, 128, 'inside the dock\'s known 200-frame ceiling');
  // every frame is one of the four cycle frames, in rotation
  pattern.frames.forEach((frame, i) => {
    assert.deepEqual([...frame], [...cycleFrame(i % 4)], `frame ${i} repeats the sweep`);
  });
  const config = patternConfig(pattern);
  assert.equal(config.frameCount, STRESS_FRAMES);
  assert.equal(config.period, 20);
});

// The real fixtures, if they are around — the runs above were captured
// from them, so this is the drift check. Skipped when the temp files are
// gone; the run totals above still pin the data.
const fixtureDir = 'C:\\Users\\potat\\AppData\\Local\\Temp\\opencode';
function fixture(name) {
  try {
    return JSON.parse(readFileSync(join(fixtureDir, `${name}.flyglow`), 'utf8'));
  } catch {
    return null;
  }
}

test('presetToConfig bakes the real gamma fixture identically', (t) => {
  const doc = fixture('dock-gamma-test');
  if (!doc) return t.skip('fixture not present');
  const config = presetToConfig(doc);
  assert.equal(config.frameCount, 1);
  assert.equal(config.period, 200, 'loopSeconds 4 over one frame');
  assert.equal(config.brightness, 100);
  const fromFixture = expandRuns(PATTERN_GAMMA);
  assert.deepEqual([...config.frames[0]], [...fromFixture]);
});

test('presetToConfig refuses everything but single-keyframe keyframe layers', () => {
  const base = {
    format: 'flyglow',
    version: 1,
    loopSeconds: 4,
    brightness: 100,
    layers: [{
      name: 'x',
      visible: true,
      effect: { type: 'keyframes', keys: [{ time: 0, colors: Array(162).fill('ffffff') }] },
    }],
  };
  const config = presetToConfig(base);
  assert.equal(config.frames[0].length, LED_COUNT * 3);
  assert.deepEqual([...config.frames[0].slice(0, 3)], [0xff, 0xff, 0xff]);

  assert.throws(() => presetToConfig({ ...base, format: 'other' }), /Not a .flyglow/);
  assert.throws(() => presetToConfig({ ...base, version: 2 }), /version 2/);
  assert.throws(
    () => presetToConfig({
      ...base,
      layers: [{ ...base.layers[0], effect: { type: 'gradient', params: {} } }],
    }),
    /only the full editor/,
  );
  assert.throws(
    () => presetToConfig({
      ...base,
      layers: [{
        ...base.layers[0],
        effect: { type: 'keyframes', keys: [{ time: 0 }, { time: 1 }] },
      }],
    }),
    /2 keyframes/,
  );
  assert.throws(
    () => presetToConfig({
      ...base,
      layers: [{ ...base.layers[0], effect: { type: 'keyframes', keys: [{ time: 0, colors: ['zz'] }] } }],
    }),
    /1 colours/,
  );
});