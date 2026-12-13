/**
 * VaderGlow — built-in reference patterns.
 *
 * Two fixed palettes, captured from the FlyGlow test fixtures
 * dock-gamma-test and dock-curve-test. Both fixtures bake with
 * outputGamma 1 and no dark lift, so the colours below go to the dock
 * exactly as stored — no gamma, no scaling — whatever ramp you are
 * checking applies to the hardware and nothing else.
 *
 * The cycle test is generated, not captured: four frames of a white dot
 * sweeping a dark base. It is the first real animation check — the dock
 * plays the frames back to back at period × 20 ms.
 *
 * The stress test is the cycle pattern stretched to 128 frames (~62 KB,
 * 1,245 packs) — comfortably inside the 200-frame animations the dock is
 * known to accept — so the interrupted-upload checklist item has a
 * several-second window to catch mid-transfer. The 39-pack cycle blob
 * transfers in ~200 ms, too fast to unplug by hand.
 *
 * The palettes are stored as run-length pairs to keep this file small;
 * expandRuns() turns them back into the 162-entry RGB frame the wire
 * protocol expects. (Gamma: alternating white/black separators with a
 * ramping grey. Curve: a dark-to-bright gradient behind the same
 * separator comb.)
 */

// [hex, count] pairs; each list totals 162 LEDs, row-major.
export const PATTERN_GAMMA = [
  ['ffffff', 1], ['000000', 1], ['ffffff', 1], ['000000', 1],
  ['ffffff', 1], ['000000', 1], ['ffffff', 1], ['bcbcbc', 7],
  ['000000', 1], ['ffffff', 1], ['000000', 1], ['ffffff', 1],
  ['000000', 1], ['ffffff', 1], ['000000', 2], ['bcbcbc', 7],
  ['ffffff', 1], ['000000', 1], ['ffffff', 1], ['000000', 1],
  ['ffffff', 1], ['000000', 1], ['ffffff', 1], ['000000', 1],
  ['bcbcbc', 8], ['000000', 1], ['ffffff', 1], ['000000', 1],
  ['ffffff', 1], ['000000', 1], ['ffffff', 1], ['000000', 2],
  ['cdcdcd', 7], ['ffffff', 1], ['000000', 1], ['ffffff', 1],
  ['000000', 1], ['ffffff', 1], ['000000', 1], ['ffffff', 1],
  ['cdcdcd', 7], ['000000', 1], ['ffffff', 1], ['000000', 1],
  ['ffffff', 1], ['000000', 1], ['ffffff', 1], ['000000', 1],
  ['cdcdcd', 6], ['ffffff', 1], ['000000', 1], ['ffffff', 1],
  ['000000', 1], ['ffffff', 1], ['000000', 1], ['d7d7d7', 6],
  ['000000', 1], ['ffffff', 1], ['000000', 1], ['ffffff', 1],
  ['000000', 2], ['d7d7d7', 5], ['ffffff', 1], ['000000', 1],
  ['ffffff', 1], ['000000', 1], ['ffffff', 1], ['d7d7d7', 5],
  ['000000', 1], ['ffffff', 1], ['000000', 1], ['ffffff', 1],
  ['000000', 1], ['d7d7d7', 4], ['ffffff', 1], ['000000', 1],
  ['ffffff', 1], ['000000', 1], ['dedede', 4], ['000000', 1],
  ['ffffff', 1], ['000000', 2], ['dedede', 3], ['ffffff', 1],
  ['000000', 1], ['ffffff', 1], ['dedede', 3], ['000000', 1],
  ['ffffff', 1], ['000000', 1], ['dedede', 2], ['ffffff', 1],
  ['000000', 1], ['dedede', 2], ['000000', 2], ['dedede', 1]];

export const PATTERN_CURVE = [
  ['0d0d0d', 14], ['161616', 15], ['222222', 16], ['323232', 15],
  ['474747', 14], ['636363', 13], ['ffffff', 1], ['000000', 1],
  ['ffffff', 1], ['000000', 1], ['ffffff', 1], ['000000', 1],
  ['bcbcbc', 6], ['000000', 1], ['ffffff', 1], ['000000', 1],
  ['ffffff', 1], ['000000', 2], ['bcbcbc', 5], ['ffffff', 1],
  ['000000', 1], ['ffffff', 1], ['000000', 1], ['ffffff', 1],
  ['bcbcbc', 5], ['000000', 1], ['ffffff', 1], ['000000', 1],
  ['ffffff', 1], ['000000', 1], ['bcbcbc', 4], ['ffffff', 1],
  ['000000', 1], ['ffffff', 1], ['000000', 1], ['dedede', 4],
  ['000000', 1], ['ffffff', 1], ['000000', 2], ['dedede', 3],
  ['ffffff', 1], ['000000', 1], ['ffffff', 1], ['dedede', 3],
  ['000000', 1], ['ffffff', 1], ['000000', 1], ['dedede', 2],
  ['ffffff', 1], ['000000', 1], ['dedede', 2], ['000000', 2],
  ['dedede', 1]];

const LED_COUNT = 162;

/**
 * "Cycle test" frame: a white dot on a dim base, one position per frame.
 *
 * @param {number} index 0–3, the frame to build
 * @returns {Uint8Array} 486 bytes
 */
export function cycleFrame(index) {
  const frame = new Uint8Array(LED_COUNT * 3);
  for (let i = 0; i < LED_COUNT; i++) {
    frame[i * 3] = 0x10;
    frame[i * 3 + 1] = 0x10;
    frame[i * 3 + 2] = 0x14;
  }
  const pos = Math.floor(((index + 0.5) / 4) * LED_COUNT); // 20, 60, 101, 141
  frame[pos * 3] = 0xff;
  frame[pos * 3 + 1] = 0xff;
  frame[pos * 3 + 2] = 0xff;
  return frame;
}

/** The stress test's frame count — 128 is inside the dock's known 200. */
export const STRESS_FRAMES = 128;

export const REFERENCE_PATTERNS = [
  { id: 'gamma', label: 'Gamma ramp', runs: PATTERN_GAMMA },
  { id: 'curve', label: 'Curve test', runs: PATTERN_CURVE },
  { id: 'cycle', label: 'Cycle test', frames: [0, 1, 2, 3].map(cycleFrame), period: 20 },
  {
    id: 'stress',
    label: 'Stress test',
    frames: Array.from({ length: STRESS_FRAMES }, (_, i) => cycleFrame(i % 4)),
    period: 20,
  },
];

/**
 * Run-length pairs -> one frame of LED_COUNT RGB bytes.
 * @param {Array<[string, number]>} runs
 * @returns {Uint8Array} 486 bytes
 */
export function expandRuns(runs) {
  const frame = new Uint8Array(LED_COUNT * 3);
  let at = 0;
  for (const [hex, count] of runs) {
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    for (let i = 0; i < count && at + 2 < frame.length; i++) {
      frame[at] = r;
      frame[at + 1] = g;
      frame[at + 2] = b;
      at += 3;
    }
  }
  if (at !== frame.length) throw new Error(`runs cover ${at / 3} LEDs, expected ${LED_COUNT}`);
  return frame;
}

/**
 * A reference pattern as a dock config.
 *
 * Single-frame patterns (the captured fixtures) loop over four seconds
 * with one frame — 4000 ms / 20 ms = 200 periods of nothing in particular,
 * the LED just holds. Multi-frame patterns (the cycle test) carry their
 * own period and cycle frame by frame. Mode 3 (custom), direction 0,
 * empty palette: the same shape FlyGlow's uploader bakes every preset
 * into.
 */
export function patternConfig(pattern) {
  const frames = pattern.frames || [expandRuns(pattern.runs)];
  return {
    frameCount: frames.length,
    period: pattern.period ?? 200,
    brightness: 100,
    mode: 3,
    direction: 0,
    colours: [],
    frames,
  };
}

// ---- .flyglow import -------------------------------------------------------

/** "rrggbbaa" (the preset spelling) -> one RGB byte triple. */
function presetColour(hex) {
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]{6,8}$/.test(hex)) {
    throw new Error(`"${hex}" is not a preset colour`);
  }
  return [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
  ];
}

/**
 * A .flyglow preset document -> a one-frame dock config.
 *
 * Phase 1 accepts the shape both test fixtures use: one visible layer,
 * effect type "keyframes", a single key whose `colors` is the flat
 * 162-entry palette (alpha dropped). Multi-key layers interpolate in the
 * full editor and are refused here with a named reason rather than
 * silently baking the first key.
 *
 * @param {object} doc parsed JSON
 */
export function presetToConfig(doc) {
  if (!doc || doc.format !== 'flyglow') throw new Error('Not a .flyglow preset.');
  if (doc.version !== 1) throw new Error(`Unsupported .flyglow version ${doc.version}.`);
  const layer = (doc.layers || []).find((l) => l && l.visible !== false && l.effect);
  if (!layer) throw new Error('The preset has no visible layer.');
  if (layer.effect.type !== 'keyframes') {
    throw new Error(`Layer "${layer.name || 'untitled'}" uses effect "${layer.effect.type}", which only the full editor can bake.`);
  }
  const keys = layer.effect.keys || [];
  if (keys.length !== 1) {
    throw new Error(`Layer "${layer.name || 'untitled'}" has ${keys.length} keyframes; Phase 1 bakes single-keyframe presets only.`);
  }
  const hexes = keys[0].colors || [];
  if (hexes.length !== LED_COUNT) {
    throw new Error(`The palette has ${hexes.length} colours, expected ${LED_COUNT}.`);
  }
  const frame = new Uint8Array(LED_COUNT * 3);
  hexes.forEach((hex, i) => frame.set(presetColour(hex), i * 3));
  // loopSeconds over one frame, in the dock's 20 ms period units.
  const seconds = Number(doc.loopSeconds) > 0 ? Number(doc.loopSeconds) : 1;
  const period = Math.min(255, Math.max(1, Math.round((seconds * 1000) / 20)));
  const brightness = Math.min(100, Math.max(1, Math.round(Number(doc.brightness) || 100)));
  return { frameCount: 1, period, brightness, mode: 3, direction: 0, colours: [], frames: [frame] };
}