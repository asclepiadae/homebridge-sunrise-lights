// @ts-check
// The sunrise curve: keyframes, interpolation, and the per-light targets sent to
// the Hue bridge. Pure functions only, so they are easy to test.

/**
 * @typedef {{ x: number, y: number }} XY
 * @typedef {{ at: number, xy: XY, brightness: number }} ColourKeyframe
 *   `at` is a fraction of the duration, 0 to 1.
 * @typedef {{ red: XY, green: XY, blue: XY }} Gamut
 * @typedef {'colour' | 'ct' | 'dim' | 'onoff'} LightKind
 * @typedef {{
 *   kind: LightKind,
 *   gamut?: Gamut,
 *   mirekMin?: number,
 *   mirekMax?: number,
 * }} LightCapabilities
 * @typedef {{
 *   brightness?: number,
 *   xy?: XY,
 *   mirek?: number,
 * }} LightTarget
 *   What a light should show at one point of the curve. Only the fields the
 *   light supports are set.
 */

/**
 * The default colour keyframes, before the final white. Colours are CIE 1931 xy
 * points; the blue and red ones are the corners of Hue's gamut C, so colour bulbs
 * show them as deep as they can.
 * @type {ReadonlyArray<ColourKeyframe>}
 */
export const DEFAULT_KEYFRAMES = Object.freeze([
  { at: 0, xy: { x: 0.1532, y: 0.0475 }, brightness: 1 }, // dark blue
  { at: 0.25, xy: { x: 0.6915, y: 0.3083 }, brightness: 3 }, // dark red
  { at: 0.5, xy: { x: 0.564, y: 0.39 }, brightness: 12 }, // orange
  { at: 0.75, xy: { x: 0.444, y: 0.461 }, brightness: 40 }, // yellow
]);

/** Hue's gamut C, used when a colour light doesn't report its own gamut. */
export const GAMUT_C = Object.freeze({
  red: { x: 0.6915, y: 0.3083 },
  green: { x: 0.17, y: 0.7 },
  blue: { x: 0.1532, y: 0.0475 },
});

export const MIN_BRIGHTNESS = 1;

/**
 * CIE xy of a black body at `kelvin` (Kim et al. cubic spline, 1667 K to 25000 K).
 * @param {number} kelvin
 * @returns {XY}
 */
export function kelvinToXy(kelvin) {
  const t = Math.min(25000, Math.max(1667, kelvin));
  const x =
    t <= 4000
      ? -0.2661239e9 / t ** 3 - 0.2343589e6 / t ** 2 + 0.8776956e3 / t + 0.17991
      : -3.0258469e9 / t ** 3 + 2.1070379e6 / t ** 2 + 0.2226347e3 / t + 0.24039;
  let y;
  if (t <= 2222) y = -1.1063814 * x ** 3 - 1.3481102 * x ** 2 + 2.18555832 * x - 0.20219683;
  else if (t <= 4000) y = -0.9549476 * x ** 3 - 1.37418593 * x ** 2 + 2.09137015 * x - 0.16748867;
  else y = 3.081758 * x ** 3 - 5.8733867 * x ** 2 + 3.75112997 * x - 0.37001483;
  return { x, y };
}

/** @param {number} kelvin */
export function kelvinToMirek(kelvin) {
  return Math.round(1e6 / kelvin);
}

/**
 * Builds the full keyframe list for an alarm: the colour keyframes (default or
 * custom), then the final white at 100% of the duration.
 * @param {{ endKelvin: number, endBrightness: number, keyframes?: ReadonlyArray<ColourKeyframe> }} options
 * @returns {ColourKeyframe[]}
 */
export function buildKeyframes({ endKelvin, endBrightness, keyframes }) {
  const colour = (keyframes && keyframes.length > 0 ? [...keyframes] : [...DEFAULT_KEYFRAMES])
    .filter((k) => k.at >= 0 && k.at < 1)
    .sort((a, b) => a.at - b.at);
  if (colour.length === 0 || colour[0].at !== 0) {
    // The curve has to start somewhere: the first keyframe is moved to the start.
    if (colour.length === 0) colour.push({ ...DEFAULT_KEYFRAMES[0] });
    else colour[0] = { ...colour[0], at: 0 };
  }
  return [...colour, { at: 1, xy: kelvinToXy(endKelvin), brightness: endBrightness }];
}

/**
 * Colour and brightness at fraction `t` (0 to 1) of the sunrise. Colour moves in a
 * straight line in CIE xy between keyframes (the path a Hue bulb takes during a
 * transition), brightness linearly.
 * @param {ReadonlyArray<ColourKeyframe>} keyframes from buildKeyframes()
 * @param {number} t
 * @returns {{ xy: XY, brightness: number }}
 */
export function pointAt(keyframes, t) {
  const u = Math.min(1, Math.max(0, t));
  let i = 0;
  while (i < keyframes.length - 2 && u >= keyframes[i + 1].at) i += 1;
  const a = keyframes[i];
  const b = keyframes[i + 1];
  const span = b.at - a.at;
  const f = span > 0 ? Math.min(1, Math.max(0, (u - a.at) / span)) : 1;
  return {
    xy: { x: a.xy.x + (b.xy.x - a.xy.x) * f, y: a.xy.y + (b.xy.y - a.xy.y) * f },
    brightness: a.brightness + (b.brightness - a.brightness) * f,
  };
}

/**
 * The closest point to `p` inside the triangle `gamut`, so a light is never asked
 * for a colour it would clip on its own (and then report a different value back).
 * @param {XY} p
 * @param {Gamut} gamut
 * @returns {XY}
 */
export function clipToGamut(p, gamut) {
  const { red: r, green: g, blue: b } = gamut;
  if (insideTriangle(p, r, g, b)) return p;
  const candidates = [closestOnSegment(p, r, g), closestOnSegment(p, g, b), closestOnSegment(p, b, r)];
  let best = candidates[0];
  for (const c of candidates) if (dist(p, c) < dist(p, best)) best = c;
  return best;
}

/**
 * What one light should show at fraction `t`, for its kind:
 * - colour: the curve's xy (clipped to its gamut) and brightness
 * - ct: white ambiance bulbs can't show blue or red, so they hold their warmest
 *   white for the first half, then move to the final white
 * - dim: brightness only
 * - onoff: nothing until the end (the run switches it on there)
 * @param {ReadonlyArray<ColourKeyframe>} keyframes
 * @param {LightCapabilities} caps
 * @param {number} t
 * @param {number} endMirek
 * @returns {LightTarget}
 */
export function targetFor(keyframes, caps, t, endMirek) {
  const { xy, brightness } = pointAt(keyframes, t);
  const bri = round2(Math.max(MIN_BRIGHTNESS, Math.min(100, brightness)));
  switch (caps.kind) {
    case 'colour':
      return { xy: roundXy(clipToGamut(xy, caps.gamut ?? GAMUT_C)), brightness: bri };
    case 'ct': {
      const warmest = caps.mirekMax ?? 454;
      const coolest = caps.mirekMin ?? 153;
      const end = Math.min(warmest, Math.max(coolest, endMirek));
      const f = t <= 0.5 ? 0 : (Math.min(1, t) - 0.5) / 0.5;
      return { mirek: Math.round(warmest + (end - warmest) * f), brightness: bri };
    }
    case 'dim':
      return { brightness: bri };
    default:
      return {};
  }
}

/**
 * The last command of a sunrise for one light: white at the final colour
 * temperature where the light has one, so it ends in white mode.
 * @param {LightCapabilities} caps
 * @param {{ endKelvin: number, endBrightness: number }} end
 * @returns {LightTarget}
 */
export function finalTargetFor(caps, { endKelvin, endBrightness }) {
  const brightness = Math.max(MIN_BRIGHTNESS, Math.min(100, endBrightness));
  const mirek = kelvinToMirek(endKelvin);
  if (caps.mirekMin !== undefined && caps.mirekMax !== undefined) {
    return { mirek: Math.min(caps.mirekMax, Math.max(caps.mirekMin, mirek)), brightness };
  }
  if (caps.kind === 'colour') {
    return { xy: roundXy(clipToGamut(kelvinToXy(endKelvin), caps.gamut ?? GAMUT_C)), brightness };
  }
  if (caps.kind === 'dim') return { brightness };
  return {};
}

/** @param {XY} p @param {XY} a @param {XY} b @param {XY} c */
function insideTriangle(p, a, b, c) {
  const d1 = cross(p, a, b);
  const d2 = cross(p, b, c);
  const d3 = cross(p, c, a);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

/** @param {XY} p @param {XY} a @param {XY} b */
function cross(p, a, b) {
  return (p.x - b.x) * (a.y - b.y) - (a.x - b.x) * (p.y - b.y);
}

/** @param {XY} p @param {XY} a @param {XY} b @returns {XY} */
function closestOnSegment(p, a, b) {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const len2 = abx * abx + aby * aby;
  const f = len2 === 0 ? 0 : Math.min(1, Math.max(0, ((p.x - a.x) * abx + (p.y - a.y) * aby) / len2));
  return { x: a.x + abx * f, y: a.y + aby * f };
}

/** @param {XY} a @param {XY} b */
export function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** @param {number} n */
function round2(n) {
  return Math.round(n * 100) / 100;
}

/** @param {XY} p @returns {XY} */
function roundXy(p) {
  return { x: Math.round(p.x * 10000) / 10000, y: Math.round(p.y * 10000) / 10000 };
}
