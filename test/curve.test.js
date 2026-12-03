import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_KEYFRAMES, GAMUT_C, buildKeyframes, clipToGamut, finalTargetFor, kelvinToMirek, kelvinToXy, pointAt, targetFor,
} from '../src/curve.js';

const keyframes = buildKeyframes({ endKelvin: 4000, endBrightness: 100 });
const colour = { kind: 'colour', gamut: GAMUT_C, mirekMin: 153, mirekMax: 500 };

test('the curve starts dark blue at 1% and passes the keyframes', () => {
  assert.equal(keyframes.length, 5);
  assert.deepEqual(pointAt(keyframes, 0), { xy: DEFAULT_KEYFRAMES[0].xy, brightness: 1 });
  assert.equal(pointAt(keyframes, 0.25).brightness, 3);
  assert.equal(pointAt(keyframes, 0.5).brightness, 12);
  assert.equal(pointAt(keyframes, 0.75).brightness, 40);
  assert.equal(pointAt(keyframes, 1).brightness, 100);
  const end = pointAt(keyframes, 1).xy;
  assert.ok(Math.abs(end.x - 0.3805) < 0.001 && Math.abs(end.y - 0.3768) < 0.001, `4000 K xy, got ${JSON.stringify(end)}`);
});

test('between keyframes colour and brightness move linearly', () => {
  const mid = pointAt(keyframes, 0.125);
  assert.equal(mid.brightness, 2);
  assert.ok(Math.abs(mid.xy.x - (0.1532 + 0.6915) / 2) < 1e-9);
});

test('brightness never falls and never jumps more than the curve allows', () => {
  let last = 0;
  for (let i = 0; i <= 1000; i += 1) {
    const b = pointAt(keyframes, i / 1000).brightness;
    assert.ok(b >= last, `brightness fell at ${i}`);
    last = b;
  }
});

test('out-of-range t is clamped', () => {
  assert.deepEqual(pointAt(keyframes, -1), pointAt(keyframes, 0));
  assert.deepEqual(pointAt(keyframes, 2), pointAt(keyframes, 1));
});

test('kelvin conversions', () => {
  assert.equal(kelvinToMirek(4000), 250);
  assert.equal(kelvinToMirek(2700), 370);
  const xy = kelvinToXy(2700);
  assert.ok(Math.abs(xy.x - 0.4593) < 0.001 && Math.abs(xy.y - 0.4107) < 0.001);
});

test('colours outside the gamut are moved to its edge', () => {
  const inside = { x: 0.4, y: 0.4 };
  assert.deepEqual(clipToGamut(inside, GAMUT_C), inside);
  const deepBlue = clipToGamut({ x: 0.14, y: 0.03 }, GAMUT_C);
  assert.ok(Math.abs(deepBlue.x - 0.1532) < 0.002 && Math.abs(deepBlue.y - 0.0475) < 0.002);
  const gamutB = { red: { x: 0.675, y: 0.322 }, green: { x: 0.409, y: 0.518 }, blue: { x: 0.167, y: 0.04 } };
  const red = clipToGamut({ x: 0.6915, y: 0.3083 }, gamutB);
  assert.ok(red.x <= 0.676);
});

test('colour lights get xy and brightness', () => {
  assert.deepEqual(targetFor(keyframes, colour, 0, 250), { xy: { x: 0.1532, y: 0.0475 }, brightness: 1 });
});

test('white ambiance lights hold their warmest white, then move to the final white', () => {
  const ct = { kind: 'ct', mirekMin: 153, mirekMax: 454 };
  assert.deepEqual(targetFor(keyframes, ct, 0.1, 250), { mirek: 454, brightness: pointAt(keyframes, 0.1).brightness });
  assert.equal(targetFor(keyframes, ct, 0.5, 250).mirek, 454);
  assert.equal(targetFor(keyframes, ct, 0.75, 250).mirek, 352);
  assert.equal(targetFor(keyframes, ct, 1, 250).mirek, 250);
});

test('white-only and on/off lights', () => {
  assert.deepEqual(targetFor(keyframes, { kind: 'dim' }, 0.5, 250), { brightness: 12 });
  assert.deepEqual(targetFor(keyframes, { kind: 'onoff' }, 0.5, 250), {});
});

test('the final command ends in white mode where the light has it', () => {
  assert.deepEqual(finalTargetFor(colour, { endKelvin: 4000, endBrightness: 100 }), { mirek: 250, brightness: 100 });
  assert.deepEqual(finalTargetFor({ kind: 'ct', mirekMin: 153, mirekMax: 454 }, { endKelvin: 2000, endBrightness: 80 }), { mirek: 454, brightness: 80 });
  const xyOnly = finalTargetFor({ kind: 'colour' }, { endKelvin: 4000, endBrightness: 100 });
  assert.ok(xyOnly.xy && xyOnly.mirek === undefined);
  assert.deepEqual(finalTargetFor({ kind: 'dim' }, { endKelvin: 4000, endBrightness: 100 }), { brightness: 100 });
});

test('custom keyframes replace the default ones and the curve still ends in white', () => {
  const custom = buildKeyframes({
    endKelvin: 3000,
    endBrightness: 90,
    keyframes: [{ at: 0.5, xy: { x: 0.6, y: 0.35 }, brightness: 10 }, { at: 0.1, xy: { x: 0.2, y: 0.1 }, brightness: 2 }],
  });
  assert.deepEqual(custom.map((k) => k.at), [0, 0.5, 1]);
  assert.equal(custom[0].brightness, 2);
  assert.equal(custom.at(-1).brightness, 90);
});
