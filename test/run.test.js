import assert from 'node:assert/strict';
import { test } from 'node:test';

import { GAMUT_C, buildKeyframes } from '../src/curve.js';
import { SunriseRun } from '../src/run.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const colourCaps = { kind: 'colour', gamut: GAMUT_C, mirekMin: 153, mirekMax: 500 };

/** Advances the mocked clock a second at a time, so timers set by timers run too. */
function advance(t, ms) {
  for (let i = 0; i < ms; i += 1000) t.mock.timers.tick(1000);
}

function makeRun(t, { durationMs = 60_000, tickMs = 10_000, lights, resume = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const sent = [];
  const ends = [];
  const run = new SunriseRun({
    name: 'Test sunrise',
    sink: { setLight: async (id, body) => { sent.push({ id, body, at: Date.now() }); } },
    log: quiet,
    startMs: Date.now(),
    durationMs,
    tickMs,
    keyframes: buildKeyframes({ endKelvin: 4000, endBrightness: 100 }),
    endKelvin: 4000,
    endBrightness: 100,
    lights: lights ?? [{ id: 'a', name: 'Lamp A', caps: colourCaps }, { id: 'b', name: 'Lamp B', caps: { kind: 'ct', mirekMin: 153, mirekMax: 454 } }],
    resume,
    onEnd: (reason) => ends.push(reason),
  });
  return { run, sent, ends };
}

test('first command switches each light on at dark blue, 1%, straight away', (t) => {
  const { run, sent } = makeRun(t);
  run.start();
  const a = sent.find((s) => s.id === 'a');
  assert.deepEqual(a.body, { on: { on: true }, dimming: { brightness: 1 }, color: { xy: { x: 0.1532, y: 0.0475 } }, dynamics: { duration: 0 } });
  const b = sent.find((s) => s.id === 'b');
  assert.deepEqual(b.body, { on: { on: true }, dimming: { brightness: 1 }, color_temperature: { mirek: 454 }, dynamics: { duration: 0 } });
  run.halt();
});

test('each tick sends the next point with a transition lasting until the next tick, then ends in white', (t) => {
  const { run, sent, ends } = makeRun(t);
  run.start();
  advance(t, 60_000);
  const a = sent.filter((s) => s.id === 'a');
  assert.equal(a.length, 7, 'switch on, start fading a second later, a command per tick, then the final white');
  assert.equal(a[1].at - a[0].at, 1000);
  assert.equal(a[1].body.dynamics.duration, 9000, 'the first fade runs to the first tick');
  assert.equal(a[1].body.dimming.brightness, pointBrightness(10 / 60));
  assert.equal(a[2].body.dynamics.duration, 10_000);
  assert.equal(a[2].body.dimming.brightness, pointBrightness(20 / 60));
  assert.equal(a[1].body.on, undefined, 'only the first command switches the light on');
  const last = a.at(-1).body;
  assert.deepEqual(last, { dimming: { brightness: 100 }, color_temperature: { mirek: 250 }, dynamics: { duration: 10_000 } });
  assert.deepEqual(ends, ['finished']);
});

function pointBrightness(t) {
  // Keyframes: 0 → 1%, 0.25 → 3%, 0.5 → 12%.
  if (t <= 0.25) return Math.round((1 + (3 - 1) * (t / 0.25)) * 100) / 100;
  return Math.round((3 + (12 - 3) * ((t - 0.25) / 0.25)) * 100) / 100;
}

test('a person switching a light off takes it out of the run; all lights off ends it', (t) => {
  const { run, sent, ends } = makeRun(t);
  run.start();
  advance(t, 10_000);
  run.handleEvents([{ type: 'update', data: [{ id: 'a', type: 'light', on: { on: false } }] }]);
  const before = sent.filter((s) => s.id === 'a').length;
  advance(t, 10_000);
  assert.equal(sent.filter((s) => s.id === 'a').length, before, 'no more commands to the light that was switched off');
  assert.ok(sent.filter((s) => s.id === 'b').length > before);
  run.handleEvents([{ type: 'update', data: [{ id: 'b', type: 'light', dimming: { brightness: 70 } }] }]);
  assert.deepEqual(ends, ['overridden']);
});

test('the bridge echoing our own changes is not mistaken for a person', (t) => {
  const { run, ends } = makeRun(t);
  run.start();
  advance(t, 10_000);
  advance(t, 10_000);
  run.handleEvents([{ type: 'update', data: [
    // The bridge reports the targets it was sent, rounded, sometimes a command late.
    { id: 'a', type: 'light', dimming: { brightness: 3.15 }, color: { xy: { x: 0.6488, y: 0.3355 } }, color_temperature: { mirek: null, mirek_valid: false } },
    { id: 'b', type: 'light', dimming: { brightness: 2.36 }, color_temperature: { mirek: 454, mirek_valid: true } },
    { id: 'a', type: 'light', dimming: { brightness: 12.2 }, color: { xy: { x: 0.564, y: 0.39 } } },
    { id: 'a', type: 'light', on: { on: true } },
  ] }]);
  assert.deepEqual(run.controlledIds, ['a', 'b']);
  assert.deepEqual(ends, []);
  run.halt();
});

test('a new colour or white chosen by hand counts as a manual change', (t) => {
  const { run } = makeRun(t);
  run.start();
  advance(t, 10_000);
  run.handleEvents([{ type: 'update', data: [{ id: 'a', type: 'light', color: { xy: { x: 0.3, y: 0.6 } } }] }]);
  assert.deepEqual(run.controlledIds, ['b']);
  run.handleEvents([{ type: 'update', data: [{ id: 'b', type: 'light', color_temperature: { mirek: 200, mirek_valid: true } }] }]);
  assert.deepEqual(run.controlledIds, []);
});

test('events right after switching on are ignored', (t) => {
  const { run } = makeRun(t);
  run.start();
  run.handleEvents([{ type: 'update', data: [{ id: 'a', type: 'light', dimming: { brightness: 50 } }] }]);
  assert.deepEqual(run.controlledIds, ['a', 'b']);
  run.halt();
});

test('stop() ends the run and sends nothing more', (t) => {
  const { run, sent, ends } = makeRun(t);
  run.start();
  const count = sent.length;
  run.stop();
  advance(t, 30_000);
  assert.equal(sent.length, count);
  assert.deepEqual(ends, ['stopped']);
});

test('resuming mid-run carries on towards the next tick', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const sent = [];
  const run = new SunriseRun({
    name: 'Resume', sink: { setLight: async (id, body) => { sent.push({ id, body }); } }, log: quiet,
    startMs: Date.now() - 30_000, durationMs: 60_000, tickMs: 10_000,
    keyframes: buildKeyframes({ endKelvin: 4000, endBrightness: 100 }), endKelvin: 4000, endBrightness: 100,
    lights: [{ id: 'a', name: 'Lamp A', caps: colourCaps }], resume: true,
  });
  run.start();
  // 30 s into 60 s, so the next tick (40 s) is at t = 2/3: between 12% (t = 0.5) and 40% (t = 0.75).
  assert.equal(sent[0].body.dimming.brightness, 30.67);
  assert.equal(sent[0].body.dynamics.duration, 10_000);
  assert.deepEqual(sent[0].body.on, { on: true });
  run.halt();
});

test('on/off-only lights switch on at the end', (t) => {
  const { run, sent } = makeRun(t, { lights: [{ id: 'plug', name: 'Plug', caps: { kind: 'onoff' } }] });
  run.start();
  assert.equal(sent.length, 0);
  advance(t, 60_000);
  assert.deepEqual(sent.map((s) => s.body), [{ on: { on: true }, dynamics: { duration: 10_000 } }]);
});
