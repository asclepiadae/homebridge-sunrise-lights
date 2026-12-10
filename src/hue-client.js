// @ts-check
// A small client for the Hue bridge's local CLIP v2 API: pairing (link button),
// reading lights and rooms, setting light state, and the event stream.
//
// The bridge serves HTTPS with its own certificate, which no public CA signs. The
// client pins it instead: pairing records the certificate's SHA-256 fingerprint,
// and every later connection must present the same certificate before any request
// (with the application key) is sent.

import https from 'node:https';
import tls from 'node:tls';

/** @typedef {import('./curve.js').LightCapabilities} LightCapabilities */
/** @typedef {import('./curve.js').LightTarget} LightTarget */

/**
 * @typedef {{
 *   info: (msg: string, ...args: unknown[]) => void,
 *   warn: (msg: string, ...args: unknown[]) => void,
 *   error: (msg: string, ...args: unknown[]) => void,
 *   debug: (msg: string, ...args: unknown[]) => void,
 * }} Logger
 */

/** @typedef {Record<string, any>} HueResource */
/** @typedef {{ type: string, data: HueResource[] }} HueEvent */

export class CertificateMismatchError extends Error {
  /** @param {string} expected @param {string} actual */
  constructor(expected, actual) {
    super(
      `The Hue bridge presented a different certificate (SHA-256 ${actual}) from the one paired (${expected}). ` +
        'If you replaced or reset the bridge, pair again in the plugin settings.',
    );
    this.name = 'CertificateMismatchError';
  }
}

export class LinkButtonError extends Error {
  constructor() {
    super('Press the round link button on the Hue bridge, then try again within 30 seconds.');
    this.name = 'LinkButtonError';
  }
}

export class HueApiError extends Error {
  /** @param {string} message @param {number} status */
  constructor(message, status) {
    super(message);
    this.name = 'HueApiError';
    this.status = status;
  }
}

/**
 * "ab:cd:…" or "abcd…" → "AB:CD:…".
 * @param {string} fp
 */
export function normalizeFingerprint(fp) {
  const hex = fp.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return hex.match(/.{1,2}/g)?.join(':') ?? '';
}

/**
 * An HTTPS agent that accepts exactly one certificate (by SHA-256 fingerprint), or,
 * with no fingerprint (pairing), any certificate while recording the one it saw.
 */
export class PinnedAgent extends https.Agent {
  /** @param {string | null} expected @param {https.AgentOptions} [options] */
  constructor(expected, options = {}) {
    super({ keepAlive: true, maxSockets: 2, ...options });
    this.expected = expected ? normalizeFingerprint(expected) : null;
    /** @type {string | null} the fingerprint of the last certificate seen */
    this.seen = null;
  }

  /**
   * Node's HTTP agent waits for the callback when this returns nothing, so the
   * request is only written once the certificate has been checked.
   * @param {import('node:https').RequestOptions} options
   * @param {(err: Error | null, stream: import('node:stream').Duplex) => void} [callback]
   * @returns {undefined}
   */
  createConnection(options, callback = () => {}) {
    const socket = tls.connect({ .../** @type {tls.ConnectionOptions} */ (options), rejectUnauthorized: false });
    const cleanup = () => {
      socket.off('error', onError);
      socket.off('secureConnect', onSecure);
    };
    /** @param {Error} err */
    const onError = (err) => {
      cleanup();
      callback(err, socket);
    };
    const onSecure = () => {
      cleanup();
      const fp = normalizeFingerprint(socket.getPeerCertificate()?.fingerprint256 ?? '');
      this.seen = fp;
      if (this.expected && fp !== this.expected) {
        socket.destroy();
        callback(new CertificateMismatchError(this.expected, fp), socket);
        return;
      }
      callback(null, socket);
    };
    socket.once('error', onError);
    socket.once('secureConnect', onSecure);
    return undefined;
  }
}

/**
 * "hue.iot", "10.0.5.10", "hue.iot:8443" or "[fd00:5::10]" → hostname and port.
 * @param {string} host
 */
export function parseHost(host) {
  const url = new URL(`https://${host.trim()}`);
  return { hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port ? Number(url.port) : 443 };
}

/**
 * @param {{
 *   host: string, agent: https.Agent, method: string, path: string,
 *   headers?: Record<string, string>, body?: unknown, timeoutMs?: number,
 * }} options
 * @returns {Promise<{ status: number, json: any }>}
 */
function requestJson({ host, agent, method, path, headers = {}, body, timeoutMs = 10000 }) {
  const { hostname, port } = parseHost(host);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname,
        port,
        method,
        path,
        agent,
        headers: {
          Accept: 'application/json',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = { raw: text };
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`Hue bridge ${host} did not answer ${method} ${path} in ${timeoutMs} ms`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * The kind of light and its colour range, from a CLIP v2 light resource.
 * @param {HueResource} light
 * @returns {LightCapabilities}
 */
export function capabilitiesOf(light) {
  /** @type {LightCapabilities} */
  const caps = { kind: 'onoff' };
  const schema = light.color_temperature?.mirek_schema;
  if (schema && typeof schema.mirek_minimum === 'number' && typeof schema.mirek_maximum === 'number') {
    caps.mirekMin = schema.mirek_minimum;
    caps.mirekMax = schema.mirek_maximum;
  }
  if (light.color?.xy) {
    caps.kind = 'colour';
    const g = light.color.gamut;
    if (g?.red && g?.green && g?.blue) caps.gamut = { red: g.red, green: g.green, blue: g.blue };
  } else if (caps.mirekMin !== undefined) {
    caps.kind = 'ct';
  } else if (light.dimming) {
    caps.kind = 'dim';
  }
  return caps;
}

/**
 * The CLIP v2 body for a light target.
 * @param {LightTarget} target
 * @param {{ on?: boolean, durationMs?: number }} [extra]
 */
export function lightBody(target, { on, durationMs } = {}) {
  /** @type {Record<string, unknown>} */
  const body = {};
  if (on !== undefined) body.on = { on };
  if (target.brightness !== undefined) body.dimming = { brightness: target.brightness };
  if (target.xy) body.color = { xy: target.xy };
  if (target.mirek !== undefined) body.color_temperature = { mirek: target.mirek };
  if (durationMs !== undefined) body.dynamics = { duration: Math.max(0, Math.round(durationMs)) };
  return body;
}

export class HueClient {
  /**
   * @param {{
   *   host: string, applicationKey: string, certificateSha256: string,
   *   log: Logger, minGapMs?: number,
   * }} options
   */
  constructor({ host, applicationKey, certificateSha256, log, minGapMs = 100 }) {
    this.host = host;
    this.applicationKey = applicationKey;
    this.certificateSha256 = certificateSha256;
    this.log = log;
    this.minGapMs = minGapMs;
    this.agent = new PinnedAgent(certificateSha256);
    /** @type {Promise<unknown>} light commands go out one at a time, minGapMs apart */
    this.queue = Promise.resolve();
    this.lastSend = 0;
    /** @type {Set<() => void>} */
    this.streams = new Set();
  }

  /**
   * Creates an application key. The bridge's link button must have been pressed
   * in the last 30 seconds. Trust on first use: the certificate seen here is the
   * one every later connection must present.
   * @param {string} host
   * @param {{ deviceType?: string }} [options]
   * @returns {Promise<{ applicationKey: string, certificateSha256: string, bridgeId?: string, bridgeName?: string }>}
   */
  static async pair(host, { deviceType = 'homebridge-sunrise-lights#homebridge' } = {}) {
    const agent = new PinnedAgent(null, { keepAlive: false });
    try {
      const config = await requestJson({ host, agent, method: 'GET', path: '/api/0/config' }).catch(() => null);
      const res = await requestJson({ host, agent, method: 'POST', path: '/api', body: { devicetype: deviceType, generateclientkey: true } });
      const first = Array.isArray(res.json) ? res.json[0] : null;
      if (first?.error?.type === 101) throw new LinkButtonError();
      if (first?.error) throw new HueApiError(`Hue bridge refused pairing: ${first.error.description}`, res.status);
      const applicationKey = first?.success?.username;
      if (!applicationKey || !agent.seen) throw new HueApiError(`Unexpected answer from ${host}: ${JSON.stringify(res.json)}`, res.status);
      return {
        applicationKey,
        certificateSha256: agent.seen,
        bridgeId: config?.json?.bridgeid,
        bridgeName: config?.json?.name,
      };
    } finally {
      agent.destroy();
    }
  }

  /** @param {string} method @param {string} path @param {unknown} [body] */
  async call(method, path, body) {
    const res = await requestJson({
      host: this.host,
      agent: this.agent,
      method,
      path,
      body,
      headers: { 'hue-application-key': this.applicationKey },
    });
    const errors = Array.isArray(res.json?.errors) ? res.json.errors : [];
    if (res.status === 403 || res.status === 401) {
      throw new HueApiError('The Hue bridge no longer accepts the application key. Pair again in the plugin settings.', res.status);
    }
    if (res.status >= 400 || (errors.length > 0 && !(res.json?.data?.length > 0))) {
      const why = errors.map((/** @type {any} */ e) => e.description).join('; ') || JSON.stringify(res.json);
      throw new HueApiError(`${method} ${path} failed (${res.status}): ${why}`, res.status);
    }
    if (errors.length > 0) this.log.debug(`${method} ${path}: ${errors.map((/** @type {any} */ e) => e.description).join('; ')}`);
    return /** @type {HueResource[]} */ (res.json?.data ?? []);
  }

  /** @param {'light' | 'room' | 'zone' | 'device'} type */
  async list(type) {
    return this.call('GET', `/clip/v2/resource/${type}`);
  }

  /** @param {string} id */
  async getLight(id) {
    const [light] = await this.call('GET', `/clip/v2/resource/light/${encodeURIComponent(id)}`);
    return light;
  }

  /**
   * Sends a state change to one light. Changes are queued and sent at most one
   * per `minGapMs`, well under the bridge's limit for light commands.
   * @param {string} id
   * @param {Record<string, unknown>} body
   */
  setLight(id, body) {
    const send = async () => {
      const wait = this.lastSend + this.minGapMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.lastSend = Date.now();
      return this.call('PUT', `/clip/v2/resource/light/${encodeURIComponent(id)}`, body);
    };
    const next = this.queue.then(send, send);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /**
   * Lights with their room names, for the settings page and the log.
   * @returns {Promise<Array<{ id: string, name: string, room: string, kind: string }>>}
   */
  async describeLights() {
    const [lights, devices, rooms] = await Promise.all([this.list('light'), this.list('device'), this.list('room')]);
    /** @type {Map<string, string>} */
    const deviceNames = new Map(devices.map((d) => [d.id, d.metadata?.name]));
    /** @type {Map<string, string>} */
    const roomOfDevice = new Map();
    for (const room of rooms) {
      for (const child of room.children ?? []) {
        if (child.rtype === 'device') roomOfDevice.set(child.rid, room.metadata?.name ?? 'Room');
      }
    }
    return lights
      .map((l) => ({
        id: l.id,
        name: l.metadata?.name ?? deviceNames.get(l.owner?.rid) ?? l.id,
        room: roomOfDevice.get(l.owner?.rid) ?? 'No room',
        kind: capabilitiesOf(l).kind,
      }))
      .sort((a, b) => a.room.localeCompare(b.room) || a.name.localeCompare(b.name));
  }

  /**
   * Follows the bridge's event stream, reconnecting after errors. Returns a
   * function that closes it.
   * @param {(events: HueEvent[]) => void} onEvents
   * @param {{ idleTimeoutMs?: number }} [options]
   */
  openEventStream(onEvents, { idleTimeoutMs = 10 * 60 * 1000 } = {}) {
    let closed = false;
    let backoff = 1000;
    /** @type {import('node:http').ClientRequest | null} */
    let current = null;
    /** @type {NodeJS.Timeout | null} */
    let retry = null;
    const agent = new PinnedAgent(this.certificateSha256, { keepAlive: false });
    const { hostname, port } = parseHost(this.host);

    const connect = () => {
      if (closed) return;
      let buffer = '';
      const req = https.request(
        {
          hostname,
          port,
          path: '/eventstream/clip/v2',
          method: 'GET',
          agent,
          headers: { Accept: 'text/event-stream', 'hue-application-key': this.applicationKey },
          timeout: idleTimeoutMs,
        },
        (res) => {
          if (res.statusCode !== 200) {
            this.log.warn(`Hue event stream answered ${res.statusCode}; retrying`);
            res.resume();
            res.on('end', reconnect);
            return;
          }
          backoff = 1000;
          this.log.debug('Hue event stream connected');
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            buffer += chunk;
            let sep;
            while ((sep = buffer.search(/\r?\n\r?\n/)) >= 0) {
              const block = buffer.slice(0, sep);
              buffer = buffer.slice(sep).replace(/^\r?\n\r?\n/, '');
              const data = block
                .split(/\r?\n/)
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trimStart())
                .join('\n');
              if (!data) continue;
              try {
                const events = JSON.parse(data);
                if (Array.isArray(events)) onEvents(events);
              } catch (err) {
                this.log.debug(`Ignoring an event stream message that isn't JSON: ${String(err)}`);
              }
            }
          });
          res.on('end', reconnect);
          res.on('error', reconnect);
        },
      );
      req.on('timeout', () => req.destroy(new Error('idle')));
      req.on('error', (err) => {
        if (!closed && err.message !== 'idle') this.log.debug(`Hue event stream: ${err.message}`);
        reconnect();
      });
      req.end();
      current = req;
    };

    let reconnecting = false;
    const reconnect = () => {
      if (closed || reconnecting) return;
      reconnecting = true;
      current?.destroy();
      retry = setTimeout(() => {
        reconnecting = false;
        connect();
      }, backoff);
      backoff = Math.min(backoff * 2, 30000);
    };

    connect();
    const close = () => {
      closed = true;
      if (retry) clearTimeout(retry);
      current?.destroy();
      agent.destroy();
      this.streams.delete(close);
    };
    this.streams.add(close);
    return close;
  }

  close() {
    for (const close of [...this.streams]) close();
    this.agent.destroy();
  }
}
