/**
 * VaderGlow — LED preview: the dock's wedge of 162 LEDs as an SVG lattice,
 * the same geometry the reference renderer draws.
 *
 * The lattice is a clean formula, verified against the reference bundle:
 * rows of 14, 15, 16, 15, 14, 13, … , 3 LEDs (row 0 at the top),
 * `cy = 60 + 19·row`, `cx = 225 + 22·(col − (n−1)/2)`, circles of radius
 * 7.5 in a 450×420 box. Row-major order, which is the wire order too:
 * LED 0 is the top-left, LED 161 the bottom-right.
 *
 * Playback ticks at the dock's own frame time — period × 20 ms per
 * frame — so what the preview shows is what the hardware will do, not
 * the reference page's doubled-speed quirk.
 */

export const ROW_LENGTHS = Object.freeze([14, 15, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);

export const WEDGE = Object.freeze({
  width: 450,
  height: 420,
  radius: 7.5,
  top: 60,
  rowPitch: 19,
  centerX: 225,
  colPitch: 22,
});

/** The wedge outline, from the reference renderer's SVG path data. */
export const WEDGE_OUTLINE =
  'M274.78 356.907C251.909 394.467 197.76 394.668 174.677 357.239C151.446 ' +
  '319.57 124.535 275.392 103.773 239.748C82.8096 203.758 57.3861 158.047 ' +
  '35.934 118.974C14.8564 80.5825 41.4546 33.7818 85.2258 32.3413C130.137 ' +
  '30.8633 182.959 29.5 225 29.5C266.782 29.5 319.212 30.8466 363.942 ' +
  '32.314C407.917 33.7566 434.505 80.9474 413.108 119.396C391.514 158.197 ' +
  '366.066 203.469 345.226 239.248C324.478 274.868 297.783 319.13 274.78 ' +
  '356.907Z';

// ---- layout (pure, testable) ------------------------------------------------

/** Where each LED sits in the 450×420 preview box, row-major. */
export function ledLayout() {
  const out = [];
  for (let row = 0; row < ROW_LENGTHS.length; row++) {
    const n = ROW_LENGTHS[row];
    const y = WEDGE.top + WEDGE.rowPitch * row;
    for (let col = 0; col < n; col++) {
      out.push({
        index: out.length,
        row,
        column: col,
        x: WEDGE.centerX + WEDGE.colPitch * (col - (n - 1) / 2),
        y,
      });
    }
  }
  return out;
}

/** LED index of a (row, column) pair, or -1 when the cell does not exist. */
export function layoutIndex(row, column) {
  if (row < 0 || row >= ROW_LENGTHS.length) return -1;
  if (column < 0 || column >= ROW_LENGTHS[row]) return -1;
  let index = 0;
  for (let r = 0; r < row; r++) index += ROW_LENGTHS[r];
  return index + column;
}

// ---- colours ------------------------------------------------------------------

/** '#rrggbb' for an [r, g, b] triple, clamped and rounded. */
export function hexOf(rgb) {
  return '#' + rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('');
}

/** Accept [r,g,b], 'rrggbb', '#rrggbb' — return [r,g,b]. */
export function normaliseColor(color) {
  if (Array.isArray(color)) return [color[0] | 0, color[1] | 0, color[2] | 0];
  const s = String(color).replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(s)) throw new Error(`"${color}" is not a colour`);
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
}

// ---- the SVG preview -----------------------------------------------------------

/**
 * Draw the wedge into a container and return a handle:
 *
 *   setColors(colors)  one frame — 162 colours, any accepted spelling
 *   play(frames, period)  loop frames at period × 20 ms per frame
 *   stop()             halt playback, keep the current frame
 *   element            the <svg> node, for styling
 *
 * @param {Element} container any element; the preview is appended to it
 */
export function createPreview(container) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${WEDGE.width} ${WEDGE.height}`);
  svg.setAttribute('class', 'led-preview');
  svg.style.display = 'block';
  svg.style.width = '100%';
  svg.style.height = 'auto';

  const outline = document.createElementNS(NS, 'path');
  outline.setAttribute('d', WEDGE_OUTLINE);
  outline.setAttribute('fill', '#101114');
  outline.setAttribute('stroke', '#2c2e33');
  outline.setAttribute('stroke-width', '2');
  svg.appendChild(outline);

  const circles = ledLayout().map(({ index, x, y }) => {
    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('cx', x);
    c.setAttribute('cy', y);
    c.setAttribute('r', WEDGE.radius);
    c.setAttribute('fill', '#000000');
    c.dataset.led = index;
    svg.appendChild(c);
    return c;
  });
  container.appendChild(svg);

  let timer = 0;

  const handle = {
    element: svg,

    setColors(colors) {
      if (colors.length !== circles.length) {
        throw new Error(`expected ${circles.length} colours, got ${colors.length}`);
      }
      colors.forEach((color, i) => {
        circles[i].setAttribute('fill', hexOf(normaliseColor(color)));
      });
    },

    /** Loop frames at the dock's frame time: period (20 ms units) × 20 ms. */
    play(frames, period) {
      handle.stop();
      if (!frames.length) return;
      const interval = Math.max(20, (period || 1) * 20);
      let at = 0;
      const step = () => handle.setColors(frames[(at++) % frames.length]);
      step();
      if (frames.length > 1) timer = setInterval(step, interval);
    },

    stop() {
      clearInterval(timer);
      timer = 0;
    },
  };
  return handle;
}