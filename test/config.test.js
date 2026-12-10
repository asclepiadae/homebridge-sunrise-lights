import assert from 'node:assert/strict';
import { test } from 'node:test';

import { homeKitName, readSettings } from '../src/config.js';

const warnings = [];
const log = { info() {}, warn: (m) => warnings.push(m), error() {}, debug() {} };

test('reads alarms with defaults', () => {
  const s = readSettings({
    bridge: { host: ' hue.iot ', applicationKey: 'k', certificateSha256: 'AA' },
    alarms: [
      { name: 'Bedroom sunrise', startTime: '6:30', days: ['Mon', 'fri', 'xyz'], lights: ['a', { id: 'b' }, 'a'] },
      { name: 'Bedroom sunrise', startTime: '07:00' },
      { name: 'Broken', startTime: '25:00' },
    ],
  }, log);
  assert.equal(s.bridge.host, 'hue.iot');
  assert.equal(s.tickMs, 10_000);
  assert.equal(s.alarms.length, 2);
  const [a, b] = s.alarms;
  assert.equal(a.startTime, '06:30');
  assert.deepEqual([...a.schedule.days], ['mon', 'fri']);
  assert.deepEqual(a.lightIds, ['a', 'b']);
  assert.equal(a.endKelvin, 4500);
  assert.equal(a.endBrightness, 100);
  assert.equal(a.ifAlreadyOn, 'skip');
  assert.equal(a.schedule.durationMs, 30 * 60_000);
  assert.notEqual(a.key, b.key, 'two alarms with one name get different keys');
  assert.equal(b.name, 'Bedroom sunrise 2');
  assert.ok(warnings.some((w) => w.includes('25:00')));
});

test('custom keyframes are checked and scaled', () => {
  const s = readSettings({
    alarms: [{ name: 'A', startTime: '06:00', days: ['mon'], lights: ['x'] }],
    keyframes: [
      { at: 0, x: 0.2, y: 0.1, brightness: 1 },
      { at: 50, x: 0.6, y: 0.35, brightness: 20 },
      { at: 75, kelvin: 3000, brightness: 60 },
      { at: 100, x: 0, y: 0, brightness: 1 },
      { at: 10 },
      { at: 20, x: 0.5, brightness: 5 },
    ],
  }, log);
  const k = s.alarms[0].keyframes;
  assert.deepEqual(k.map((f) => f.at), [0, 0.5, 0.75, 1]);
  assert.equal(k[1].mirek, undefined);
  assert.equal(k[2].mirek, 333, 'a keyframe can be a white in kelvin');
  assert.equal(k[3].mirek, 222, 'the default final white is 4500 K');
});

test('HomeKit names are cleaned up', () => {
  assert.equal(homeKitName('  Bedroom: sunrise! '), 'Bedroom sunrise');
  assert.equal(homeKitName('***'), 'Sunrise');
  assert.equal(homeKitName("Phil's lamp"), "Phil's lamp");
});
