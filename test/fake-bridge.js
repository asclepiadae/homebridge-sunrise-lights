// A stand-in Hue bridge for tests: HTTPS with a throwaway self-signed certificate,
// the CLIP v2 endpoints the plugin uses, and an event stream.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

/** Makes a self-signed certificate with openssl. */
export function makeCertificate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-hue-'));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=001788fffe000000'], { stdio: 'ignore' });
  const pems = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  fs.rmSync(dir, { recursive: true, force: true });
  return pems;
}

export const APP_KEY = 'test-application-key';

export function sampleLights() {
  return [
    {
      id: 'light-colour', type: 'light', owner: { rid: 'dev-1', rtype: 'device' }, metadata: { name: 'Bedside left' },
      on: { on: false }, dimming: { brightness: 50, min_dim_level: 0.2 },
      color_temperature: { mirek: 366, mirek_valid: true, mirek_schema: { mirek_minimum: 153, mirek_maximum: 500 } },
      color: { xy: { x: 0.45, y: 0.41 }, gamut_type: 'C', gamut: { red: { x: 0.6915, y: 0.3083 }, green: { x: 0.17, y: 0.7 }, blue: { x: 0.1532, y: 0.0475 } } },
    },
    {
      id: 'light-ambiance', type: 'light', owner: { rid: 'dev-2', rtype: 'device' }, metadata: { name: 'Ceiling' },
      on: { on: false }, dimming: { brightness: 80 },
      color_temperature: { mirek: 300, mirek_valid: true, mirek_schema: { mirek_minimum: 153, mirek_maximum: 454 } },
    },
    {
      id: 'light-white', type: 'light', owner: { rid: 'dev-3', rtype: 'device' }, metadata: { name: 'Hallway' },
      on: { on: true }, dimming: { brightness: 100 },
    },
  ];
}

/**
 * Starts a fake bridge on a random port.
 * @returns {Promise<{ host: string, port: number, server: https.Server, state: any, emit: (events: any[]) => void, close: () => Promise<void> }>}
 */
export async function startFakeBridge({ cert = makeCertificate() } = {}) {
  const state = {
    linkButton: false,
    lights: sampleLights(),
    puts: /** @type {Array<{ id: string, body: any, at: number }>} */ ([]),
    requests: /** @type {Array<{ method: string, url: string, key: string | undefined }>} */ ([]),
  };
  /** @type {Set<import('node:http').ServerResponse>} */
  const streams = new Set();

  const server = https.createServer(cert, (req, res) => {
    const key = /** @type {string | undefined} */ (req.headers['hue-application-key']);
    state.requests.push({ method: req.method ?? '', url: req.url ?? '', key });
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const json = (status, value) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (req.method === 'GET' && req.url === '/api/0/config') return json(200, { name: 'Fake Hue', bridgeid: '001788FFFE000000' });
      if (req.method === 'POST' && req.url === '/api') {
        if (!state.linkButton) return json(200, [{ error: { type: 101, address: '', description: 'link button not pressed' } }]);
        return json(200, [{ success: { username: APP_KEY, clientkey: 'ABCDEF' } }]);
      }
      if (key !== APP_KEY) return json(403, { errors: [{ description: 'unauthorized user' }], data: [] });
      if (req.method === 'GET' && req.url === '/eventstream/clip/v2') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write(': hi\n\n');
        streams.add(res);
        res.on('close', () => streams.delete(res));
        return;
      }
      const m = /^\/clip\/v2\/resource\/(\w+)(?:\/([\w-]+))?$/.exec(req.url ?? '');
      if (!m) return json(404, { errors: [{ description: 'not found' }], data: [] });
      const [, type, id] = m;
      if (req.method === 'GET' && type === 'light') {
        const list = id ? state.lights.filter((l) => l.id === id) : state.lights;
        return json(200, { errors: [], data: list });
      }
      if (req.method === 'GET' && type === 'device') {
        return json(200, { errors: [], data: state.lights.map((l) => ({ id: l.owner.rid, type: 'device', metadata: { name: `${l.metadata.name} device` } })) });
      }
      if (req.method === 'GET' && type === 'room') {
        return json(200, { errors: [], data: [{ id: 'room-1', type: 'room', metadata: { name: 'Bedroom' }, children: [{ rid: 'dev-1', rtype: 'device' }, { rid: 'dev-2', rtype: 'device' }] }] });
      }
      if (req.method === 'PUT' && type === 'light' && id) {
        const light = state.lights.find((l) => l.id === id);
        if (!light) return json(404, { errors: [{ description: `light ${id} not found` }], data: [] });
        const parsed = JSON.parse(body || '{}');
        state.puts.push({ id, body: parsed, at: Date.now() });
        if (parsed.on) light.on = parsed.on;
        if (parsed.dimming) light.dimming = { ...light.dimming, ...parsed.dimming };
        return json(200, { errors: [], data: [{ rid: id, rtype: 'light' }] });
      }
      return json(405, { errors: [{ description: 'method not allowed' }], data: [] });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  return {
    host: `127.0.0.1:${port}`,
    port,
    server,
    state,
    emit(events) {
      const msg = `id: 1:0\ndata: ${JSON.stringify(events)}\n\n`;
      for (const res of streams) res.write(msg);
    },
    close: () => new Promise((resolve) => {
      for (const res of streams) res.destroy();
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

// `node test/fake-bridge.js` runs one for trying the plugin by hand.
if (import.meta.url === `file://${process.argv[1]}`) {
  const bridge = await startFakeBridge();
  bridge.state.linkButton = true;
  console.log(`Fake Hue bridge on https://${bridge.host} (link button pressed). Ctrl-C to stop.`);
  setInterval(() => {
    const last = bridge.state.puts.at(-1);
    if (last) console.log(new Date().toISOString(), last.id, JSON.stringify(last.body));
  }, 5000);
}
