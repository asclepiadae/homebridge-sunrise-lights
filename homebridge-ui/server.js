// @ts-check
// The settings page's server side: pairing with the Hue bridge and listing its lights.
// Homebridge's UI starts this while the plugin's settings are open.

import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';

import { HueClient, LinkButtonError } from '../src/hue-client.js';

/** @type {import('../src/hue-client.js').Logger} */
const log = {
  info: (msg) => console.log(msg),
  warn: (msg) => console.warn(msg),
  error: (msg) => console.error(msg),
  debug: () => {},
};

class SunriseUiServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    this.onRequest('/pair', this.pair.bind(this));
    this.onRequest('/lights', this.lights.bind(this));
    this.ready();
  }

  /** @param {{ host?: string }} payload */
  async pair(payload) {
    const host = String(payload?.host ?? '').trim();
    if (!host) throw new RequestError('Enter the Hue bridge address first (for example hue.iot).', { status: 400 });
    try {
      return await HueClient.pair(host);
    } catch (err) {
      if (err instanceof LinkButtonError) throw new RequestError(err.message, { status: 409, linkButton: true });
      throw new RequestError(`Couldn't pair with ${host}: ${err instanceof Error ? err.message : String(err)}`, { status: 502 });
    }
  }

  /** @param {{ host?: string, applicationKey?: string, certificateSha256?: string }} payload */
  async lights(payload) {
    const { host, applicationKey, certificateSha256 } = payload ?? {};
    if (!host || !applicationKey || !certificateSha256) {
      throw new RequestError('Pair with the Hue bridge first.', { status: 400 });
    }
    const client = new HueClient({ host, applicationKey, certificateSha256, log });
    try {
      return await client.describeLights();
    } catch (err) {
      throw new RequestError(`Couldn't read the lights from ${host}: ${err instanceof Error ? err.message : String(err)}`, { status: 502 });
    } finally {
      client.close();
    }
  }
}

(() => new SunriseUiServer())();
