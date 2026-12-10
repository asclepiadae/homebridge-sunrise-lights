// @ts-check
// The sunrise curve: keyframes, interpolation, and the per-light targets sent to
// the Hue bridge. Pure functions only, so they are easy to test.

/**
 * @typedef {{ x: number, y: number }} XY
 * @typedef {{ at: number, xy: XY, brightness: number, mirek?: number }} ColourKeyframe
 *   `at` is a fraction of the duration, 0 to 1. A white keyframe also has `mirek`
 *   (its colour temperature); `xy` is then the matching point on the black-body
 *   curve.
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
 * The default keyframes before the final white, after the sunrise automation
 * shared on the Home Assistant forum ("I made an artificial sunrise that uses
 * science to help wake me up in the morning", 2026). It runs in four equal phases:
 * - Ignition: deep red-brown (RGB 68, 28, 0), from 1% up to 25%. Long-wavelength
 *   light (over 600 nm) barely reaches the melanopsin receptors, so it wakes you
 *   gently without cutting melatonin short.
 * - Dawn: warm salmon-orange (RGB 160, 85, 68) at 51%.
 * - Rise: neutral white (4239 K) at 75%.
 * - Peak: the final white at 100%. The thread ends at blue-enriched 6500 K, which
 *   the ipRGC receptors (peak about 480 nm) answer with the cortisol awakening
 *   response; this plugin's default is a slightly warmer 4500 K.
 * Brightness rises in steady steps alongside colour temperature, so the dawn looks
 * even rather than sudden. The RGB colours are converted to CIE xy the way Home
 * Assistant does it for Hue bulbs (sRGB, then Philips wide-gamut D65).
 * @type {ReadonlyArray<ColourKeyframe>}
 */
export const DEFAULT_KEYFRAMES = Object.freeze([
  { at: 0, xy: { x: 0.616, y: 0.371 }, brightness: 1 }, // deep red-brown, just on
  { at: 0.25, xy: { x: 0.616, y: 0.371 }, brightness: 25 }, // deep red-brown
  { at: 0.5, xy: { x: 0.531, y: 0.337 }, brightness: 51 }, // salmon-orange
  whiteKeyframe(0.75, 4239, 75), // neutral white
]);

/** The default final white (K). */
export const DEFAULT_END_KELVIN = 4500;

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
 * A keyframe that is white at `kelvin`.
 * @param {number} at @param {number} kelvin @param {number} brightness
 * @returns {ColourKeyframe}
 */
export function whiteKeyframe(at, kelvin, brightness) {
  const mirek = kelvinToMirek(kelvin);
  return { at, xy: mirekToXy(mirek), brightness, mirek };
}

/** @param {number} mirek */
function mirekToXy(mirek) {
  const { x, y } = kelvinToXy(1e6 / mirek);
  return { x: Math.round(x * 10000) / 10000, y: Math.round(y * 10000) / 10000 };
}

/**
 * Builds the full keyframe list for an alarm: the colour keyframes (default or
 * custom), then the final white at 100% of the duration.
 *
 * The default curve follows the alarm's end settings: its brightness steps are
 * scaled to the final brightness, and its neutral white is never cooler than the
 * final white, so the curve only ever gets brighter and cooler. Custom keyframes
 * are used as written.
 * @param {{ endKelvin: number, endBrightness: number, keyframes?: ReadonlyArray<ColourKeyframe> }} options
 * @returns {ColourKeyframe[]}
 */
export function buildKeyframes({ endKelvin, endBrightness, keyframes }) {
  const end = whiteKeyframe(1, endKelvin, endBrightness);
  const custom = keyframes && keyframes.length > 0;
  const colour = (custom ? [...keyframes] : DEFAULT_KEYFRAMES.map((k) => fitToEnd(k, end)))
    .filter((k) => k.at >= 0 && k.at < 1)
    .sort((a, b) => a.at - b.at);
  if (colour.length === 0 || colour[0].at !== 0) {
    // The curve has to start somewhere: the first keyframe is moved to the start.
    if (colour.length === 0) colour.push({ ...DEFAULT_KEYFRAMES[0] });
    else colour[0] = { ...colour[0], at: 0 };
  }
  return [...colour, end];
}

/**
 * @param {ColourKeyframe} k a default keyframe
 * @param {ColourKeyframe} end the final white
 * @returns {ColourKeyframe}
 */
function fitToEnd(k, end) {
  const brightness = k.at === 0 ? k.brightness : Math.max(MIN_BRIGHTNESS, round2((k.brightness * end.brightness) / 100));
  if (k.mirek !== undefined && end.mirek !== undefined && k.mirek < end.mirek) {
    return { ...k, xy: end.xy, mirek: end.mirek, brightness };
  }
  return { ...k, brightness };
}

/**
 * The keyframes either side of fraction `t`, and how far `t` is between them.
 * @param {ReadonlyArray<ColourKeyframe>} keyframes
 * @param {number} t
 */
function segmentAt(keyframes, t) {
  const u = Math.min(1, Math.max(0, t));
  let i = 0;
  while (i < keyframes.length - 2 && u >= keyframes[i + 1].at) i += 1;
  const a = keyframes[i];
  const b = keyframes[i + 1];
  const span = b.at - a.at;
  const f = span > 0 ? Math.min(1, Math.max(0, (u - a.at) / span)) : 1;
  return { a, b, f };
}

/**
 * Colour and brightness at fraction `t` (0 to 1) of the sunrise. Between two white
 * keyframes the colour temperature moves linearly in mirek, along the black-body
 * curve; otherwise colour moves in a straight line in CIE xy (the path a Hue bulb
 * takes during a transition). Brightness moves linearly.
 * @param {ReadonlyArray<ColourKeyframe>} keyframes from buildKeyframes()
 * @param {number} t
 * @returns {{ xy: XY, brightness: number, mirek?: number }}
 */
export function pointAt(keyframes, t) {
  const { a, b, f } = segmentAt(keyframes, t);
  const brightness = a.brightness + (b.brightness - a.brightness) * f;
  if (a.mirek !== undefined && b.mirek !== undefined) {
    const mirek = a.mirek + (b.mirek - a.mirek) * f;
    return { xy: f === 0 ? a.xy : f === 1 ? b.xy : mirekToXy(mirek), brightness, mirek };
  }
  return {
    xy: { x: a.xy.x + (b.xy.x - a.xy.x) * f, y: a.xy.y + (b.xy.y - a.xy.y) * f },
    brightness,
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
 * - colour: between white keyframes, the colour temperature (white mode) where the
 *   light has one; otherwise the curve's xy, clipped to its gamut. Brightness too.
 * - ct: white ambiance bulbs can't show red or orange, so they hold their warmest
 *   white through the colour keyframes, then follow the whites
 * - dim: brightness only
 * - onoff: nothing until the end (the run switches it on there)
 * @param {ReadonlyArray<ColourKeyframe>} keyframes
 * @param {LightCapabilities} caps
 * @param {number} t
 * @returns {LightTarget}
 */
export function targetFor(keyframes, caps, t) {
  const point = pointAt(keyframes, t);
  const bri = round2(Math.max(MIN_BRIGHTNESS, Math.min(100, point.brightness)));
  const hasCt = caps.mirekMin !== undefined && caps.mirekMax !== undefined;
  switch (caps.kind) {
    case 'colour':
      if (point.mirek !== undefined && hasCt) {
        return { mirek: clampMirek(point.mirek, caps), brightness: bri };
      }
      return { xy: roundXy(clipToGamut(point.xy, caps.gamut ?? GAMUT_C)), brightness: bri };
    case 'ct': {
      const warmest = caps.mirekMax ?? 454;
      const { a, b, f } = segmentAt(keyframes, t);
      const from = a.mirek ?? warmest;
      const to = b.mirek ?? warmest;
      return { mirek: clampMirek(from + (to - from) * f, caps), brightness: bri };
    }
    case 'dim':
      return { brightness: bri };
    default:
      return {};
  }
}

/**
 * @param {number} mirek
 * @param {LightCapabilities} caps
 */
function clampMirek(mirek, caps) {
  return Math.round(Math.min(caps.mirekMax ?? 454, Math.max(caps.mirekMin ?? 153, mirek)));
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
  if (caps.mirekMin !== undefined && caps.mirekMax !== undefined) {
    return { mirek: clampMirek(kelvinToMirek(endKelvin), caps), brightness };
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
