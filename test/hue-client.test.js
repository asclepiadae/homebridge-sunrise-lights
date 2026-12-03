import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { CertificateMismatchError, HueClient, LinkButtonError, capabilitiesOf, lightBody, normalizeFingerprint, parseHost } from '../src/hue-client.js';
import { APP_KEY, startFakeBridge } from './fake-bridge.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let bridge;

before(async () => {
  bridge = await startFakeBridge();
});
after(async () => {
  await bridge.close();
});

test('host parsing', () => {
  assert.deepEqual(parseHost('hue.iot'), { hostname: 'hue.iot', port: 443 });
  assert.deepEqual(parseHost('10.0.5.10:8443'), { hostname: '10.0.5.10', port: 8443 });
  assert.deepEqual(parseHost('[fd00:5::10]'), { hostname: 'fd00:5::10', port: 443 });
  assert.equal(normalizeFingerprint('ab:cd:0f'), 'AB:CD:0F');
  assert.equal(normalizeFingerprint('abcd0f'), 'AB:CD:0F');
});

test('pairing asks for the link button, then returns a key and the certificate fingerprint', async () => {
  bridge.state.linkButton = false;
  await assert.rejects(HueClient.pair(bridge.host), LinkButtonError);
  bridge.state.linkButton = true;
  const paired = await HueClient.pair(bridge.host);
  assert.equal(paired.applicationKey, APP_KEY);
  assert.match(paired.certificateSha256, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.equal(paired.bridgeName, 'Fake Hue');
});

test('a paired client reads lights and rooms, and sends light commands', async () => {
  const { certificateSha256 } = await HueClient.pair(bridge.host);
  const client = new HueClient({ host: bridge.host, applicationKey: APP_KEY, certificateSha256, log: quiet, minGapMs: 20 });
  try {
    const described = await client.describeLights();
    assert.deepEqual(described.map((l) => [l.room, l.name, l.kind]), [
      ['Bedroom', 'Bedside left', 'colour'],
      ['Bedroom', 'Ceiling', 'ct'],
      ['No room', 'Hallway', 'dim'],
    ]);
    const t0 = Date.now();
    await Promise.all([
      client.setLight('light-colour', { on: { on: true }, dimming: { brightness: 1 } }),
      client.setLight('light-colour', { dimming: { brightness: 2 } }),
    ]);
    const puts = bridge.state.puts.filter((p) => p.at >= t0);
    assert.deepEqual(puts.map((p) => p.body.dimming.brightness), [1, 2]);
    assert.ok(puts[1].at - puts[0].at >= 15, 'commands are spaced out');
    await assert.rejects(client.setLight('no-such-light', {}), /not found/);
  } finally {
    client.close();
  }
});

test('a different certificate is refused before the application key is sent', async () => {
  const other = await startFakeBridge();
  try {
    const { certificateSha256 } = await HueClient.pair(bridge.host);
    const client = new HueClient({ host: other.host, applicationKey: APP_KEY, certificateSha256, log: quiet });
    await assert.rejects(client.list('light'), CertificateMismatchError);
    assert.equal(other.state.requests.length, 0, 'the impostor saw no request at all');
    client.close();
  } finally {
    await other.close();
  }
});

test('the event stream delivers change events', async () => {
  const { certificateSha256 } = await HueClient.pair(bridge.host);
  const client = new HueClient({ host: bridge.host, applicationKey: APP_KEY, certificateSha256, log: quiet });
  try {
    const got = new Promise((resolve) => {
      client.openEventStream((events) => resolve(events));
    });
    // Wait for the stream to connect before sending.
    for (let i = 0; i < 50 && !bridge.state.requests.some((r) => r.url === '/eventstream/clip/v2'); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 50));
    const events = [{ type: 'update', data: [{ id: 'light-colour', type: 'light', on: { on: false } }] }];
    bridge.emit(events);
    assert.deepEqual(await got, events);
  } finally {
    client.close();
  }
});

test('capabilities and request bodies', () => {
  assert.equal(capabilitiesOf({ color: { xy: { x: 0.3, y: 0.3 } }, dimming: {} }).kind, 'colour');
  assert.deepEqual(capabilitiesOf({ color_temperature: { mirek_schema: { mirek_minimum: 153, mirek_maximum: 454 } }, dimming: {} }), { kind: 'ct', mirekMin: 153, mirekMax: 454 });
  assert.equal(capabilitiesOf({ dimming: {} }).kind, 'dim');
  assert.equal(capabilitiesOf({ on: { on: true } }).kind, 'onoff');
  assert.deepEqual(lightBody({ brightness: 5, xy: { x: 0.5, y: 0.4 } }, { on: true, durationMs: 9999.6 }), {
    on: { on: true }, dimming: { brightness: 5 }, color: { xy: { x: 0.5, y: 0.4 } }, dynamics: { duration: 10000 },
  });
});
