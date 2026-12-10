import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_END_KELVIN, DEFAULT_KEYFRAMES, GAMUT_C, buildKeyframes, clipToGamut, finalTargetFor, kelvinToMirek, kelvinToXy, pointAt, targetFor, whiteKeyframe,
} from '../src/curve.js';

const keyframes = buildKeyframes({ endKelvin: 6500, endBrightness: 100 });
const colour = { kind: 'colour', gamut: GAMUT_C, mirekMin: 153, mirekMax: 500 };

test('the curve starts deep red at 1% and passes the keyframes', () => {
  assert.equal(keyframes.length, 5);
  assert.deepEqual(pointAt(keyframes, 0), { xy: DEFAULT_KEYFRAMES[0].xy, brightness: 1 });
  assert.deepEqual(pointAt(keyframes, 0.25), { xy: { x: 0.616, y: 0.371 }, brightness: 25 });
  assert.deepEqual(pointAt(keyframes, 0.5), { xy: { x: 0.531, y: 0.337 }, brightness: 51 });
  assert.equal(pointAt(keyframes, 0.75).brightness, 75);
  assert.equal(pointAt(keyframes, 0.75).mirek, 236);
  assert.equal(pointAt(keyframes, 1).brightness, 100);
  assert.equal(pointAt(keyframes, 1).mirek, 154);
  const end = pointAt(keyframes, 1).xy;
  assert.ok(Math.abs(end.x - 0.3135) < 0.001 && Math.abs(end.y - 0.3237) < 0.001, `6500 K xy, got ${JSON.stringify(end)}`);
});

test('between keyframes colour and brightness move linearly; between whites, along the black-body curve', () => {
  const ignition = pointAt(keyframes, 0.125);
  assert.equal(ignition.brightness, 13);
  assert.deepEqual(ignition.xy, { x: 0.616, y: 0.371 });
  const dawn = pointAt(keyframes, 0.375);
  assert.equal(dawn.brightness, 38);
  assert.ok(Math.abs(dawn.xy.x - (0.616 + 0.531) / 2) < 1e-9);
  assert.equal(dawn.mirek, undefined);
  const peak = pointAt(keyframes, 0.875);
  assert.equal(peak.mirek, (236 + 154) / 2);
  assert.deepEqual(peak.xy, (({ x, y }) => ({ x: Math.round(x * 1e4) / 1e4, y: Math.round(y * 1e4) / 1e4 }))(kelvinToXy(1e6 / 195)));
});

test('brightness never falls and colour temperature never warms', () => {
  let last = 0;
  let lastMirek = Infinity;
  for (let i = 0; i <= 1000; i += 1) {
    const p = pointAt(keyframes, i / 1000);
    assert.ok(p.brightness >= last, `brightness fell at ${i}`);
    last = p.brightness;
    if (p.mirek !== undefined) {
      assert.ok(p.mirek <= lastMirek, `white warmed at ${i}`);
      lastMirek = p.mirek;
    }
  }
});

test('the default curve follows the final white and brightness', () => {
  const dim = buildKeyframes({ endKelvin: 4000, endBrightness: 60 });
  assert.deepEqual(dim.map((k) => k.brightness), [1, 15, 30.6, 45, 60]);
  assert.equal(dim[3].mirek, 250, 'the neutral white is never cooler than the final white');
  assert.deepEqual(dim[3].xy, dim[4].xy);
  const full = buildKeyframes({ endKelvin: DEFAULT_END_KELVIN, endBrightness: 100 });
  assert.equal(full[3].mirek, 236, 'a cooler final white keeps the 4239 K step');
  assert.equal(full[4].mirek, 222, 'the default final white is 4500 K');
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

test('colour lights get xy and brightness, then white mode between the whites', () => {
  assert.deepEqual(targetFor(keyframes, colour, 0), { xy: { x: 0.6131, y: 0.3672 }, brightness: 1 }, 'deep red, moved into gamut C');
  assert.deepEqual(targetFor(keyframes, colour, 0.5), { xy: { x: 0.531, y: 0.337 }, brightness: 51 });
  assert.ok(targetFor(keyframes, colour, 0.7).xy, 'still a colour on the way to the neutral white');
  assert.deepEqual(targetFor(keyframes, colour, 0.75), { mirek: 236, brightness: 75 });
  assert.deepEqual(targetFor(keyframes, colour, 5 / 6), { mirek: 209, brightness: 83.33 });
  const xyOnly = targetFor(keyframes, { kind: 'colour' }, 0.9);
  assert.ok(xyOnly.xy && xyOnly.mirek === undefined, 'a colour light without colour temperature stays on xy');
});

test('white ambiance lights hold their warmest white through the colours, then follow the whites', () => {
  const ct = { kind: 'ct', mirekMin: 153, mirekMax: 454 };
  assert.deepEqual(targetFor(keyframes, ct, 0.1), { mirek: 454, brightness: 10.6 });
  assert.equal(targetFor(keyframes, ct, 0.5).mirek, 454);
  assert.equal(targetFor(keyframes, ct, 0.625).mirek, 345);
  assert.equal(targetFor(keyframes, ct, 0.75).mirek, 236);
  assert.equal(targetFor(keyframes, ct, 1).mirek, 154);
  assert.equal(targetFor(keyframes, { kind: 'ct', mirekMin: 200, mirekMax: 400 }, 1).mirek, 200, 'clamped to the bulb');
});

test('white-only and on/off lights', () => {
  assert.deepEqual(targetFor(keyframes, { kind: 'dim' }, 0.5), { brightness: 51 });
  assert.deepEqual(targetFor(keyframes, { kind: 'onoff' }, 0.5), {});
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
  assert.equal(custom[1].brightness, 10, 'custom keyframes are not scaled');
  assert.equal(custom.at(-1).brightness, 90);
});

test('custom white keyframes fade along the whites', () => {
  const custom = buildKeyframes({
    endKelvin: 6500,
    endBrightness: 100,
    keyframes: [{ at: 0, xy: { x: 0.6, y: 0.35 }, brightness: 1 }, whiteKeyframe(0.5, 2700, 50)],
  });
  assert.equal(custom[1].mirek, 370);
  assert.equal(pointAt(custom, 0.75).mirek, (370 + 154) / 2);
});
