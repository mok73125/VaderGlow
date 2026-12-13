/**
 * preview.js: the lattice maths is pure, so it gets pinned here even
 * though the SVG builder itself only runs in a browser.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ROW_LENGTHS,
  WEDGE,
  ledLayout,
  layoutIndex,
  hexOf,
  normaliseColor,
  createPreview,
} from '../web/js/preview.js';

test('the lattice holds 162 LEDs in the documented row shape', () => {
  assert.equal(ROW_LENGTHS.reduce((a, b) => a + b, 0), 162);
  const layout = ledLayout();
  assert.equal(layout.length, 162);
  // row-major: LED 0 top-left, LED 161 bottom-right of the last short row
  assert.deepEqual([layout[0].x, layout[0].y], [225 + 22 * (0 - 6.5), 60]);
  assert.deepEqual([layout[0].row, layout[0].column], [0, 0]);
  assert.deepEqual([layout[161].x, layout[161].y], [225 + 22 * 1, 60 + 19 * 15]);
  assert.deepEqual([layout[161].row, layout[161].column], [15, 2]);
});

test('layoutIndex inverts ledLayout, and refuses nonexistent cells', () => {
  const layout = ledLayout();
  for (const led of layout) {
    assert.equal(layoutIndex(led.row, led.column), led.index);
  }
  assert.equal(layoutIndex(15, 3), -1, 'row 15 has only 3 LEDs');
  assert.equal(layoutIndex(16, 0), -1);
  assert.equal(layoutIndex(0, 14), -1, 'row 0 has only 14 LEDs');
  assert.equal(layoutIndex(-1, 0), -1);
});

test('colours round-trip through hex', () => {
  assert.equal(hexOf([255, 0, 128]), '#ff0080');
  assert.equal(hexOf([0, 0, 0]), '#000000');
  assert.deepEqual(normaliseColor('#ff0080'), [255, 0, 128]);
  assert.deepEqual(normaliseColor('ff0080'), [255, 0, 128]);
  assert.deepEqual(normaliseColor([300, -5, 12.7]), [300, -5, 12], 'normalise only truncates; hexOf clamps');
  assert.throws(() => normaliseColor('nope'), /not a colour/);
});

test('the wedge constants are the reference ones', () => {
  assert.equal(WEDGE.width, 450);
  assert.equal(WEDGE.height, 420);
  assert.equal(WEDGE.radius, 7.5);
  assert.equal(WEDGE.top, 60);
  assert.equal(WEDGE.rowPitch, 19);
  assert.equal(WEDGE.centerX, 225);
  assert.equal(WEDGE.colPitch, 22);
});

// ---- playback (needs a DOM shim and a captured setInterval) ------------------

/**
 * The playback loop used to redraw frame 0 forever because the frame
 * counter was never advanced. These tests pin the ticking behaviour
 * with the smallest DOM shim that createPreview accepts.
 */
function withShimmedDom(fn) {
  const saved = {
    document: globalThis.document,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };
  const element = () => {
    const el = {
      children: [],
      style: {},
      dataset: {},
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      appendChild(child) { this.children.push(child); return child; },
    };
    return el;
  };
  globalThis.document = { createElementNS: (ns, tag) => Object.assign(element(), { tag }) };
  const scheduled = [];
  globalThis.setInterval = (step, ms) => scheduled.push({ step, ms });
  globalThis.clearInterval = () => {};
  try {
    return fn({ element, scheduled });
  } finally {
    Object.assign(globalThis, saved);
  }
}

/** One frame of 162 colours with a single white LED at the given index. */
function frameWithWhiteAt(index) {
  return Array.from({ length: 162 }, (_, i) => (i === index ? [255, 255, 255] : [0, 0, 0]));
}

test('a single frame renders without scheduling a loop', () => {
  withShimmedDom(({ element, scheduled }) => {
    const container = element();
    const handle = createPreview(container);
    const circles = handle.element.children.filter((c) => c.tag === 'circle');
    assert.equal(circles.length, 162, 'the full wedge is drawn');

    handle.play([frameWithWhiteAt(7)], 200);
    assert.equal(circles[7].attrs.fill, '#ffffff');
    assert.equal(circles[0].attrs.fill, '#000000');
    assert.equal(scheduled.length, 0, 'a one-frame config must not loop');
  });
});

test('playback advances through the frames and wraps', () => {
  withShimmedDom(({ element, scheduled }) => {
    const handle = createPreview(element());
    const circles = handle.element.children.filter((c) => c.tag === 'circle');
    const frames = [frameWithWhiteAt(20), frameWithWhiteAt(60), frameWithWhiteAt(101), frameWithWhiteAt(141)];

    handle.play(frames, 20);

    // the first frame shows immediately
    assert.equal(circles[20].attrs.fill, '#ffffff');
    // and the loop is scheduled at the dock's frame time: period × 20 ms
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].ms, 400);

    const { step } = scheduled[0];
    const whitesAt = () =>
      circles.filter((c) => c.attrs.fill === '#ffffff').length === 1
        ? circles.findIndex((c) => c.attrs.fill === '#ffffff')
        : -1;

    assert.equal(whitesAt(), 20, 'frame 0 on screen');
    step();
    assert.equal(whitesAt(), 60, 'frame 1 after one tick');
    step();
    assert.equal(whitesAt(), 101, 'frame 2 after two ticks');
    step();
    assert.equal(whitesAt(), 141, 'frame 3 after three ticks');
    step();
    assert.equal(whitesAt(), 20, 'wraps back to frame 0');
    step();
    assert.equal(whitesAt(), 60, 'keeps ticking');
  });
});