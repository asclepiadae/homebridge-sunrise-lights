// @ts-check
// The Homebridge platform: three HomeKit switches per alarm, a once-a-second check
// for sunrises that are due, and the runs themselves.

import path from 'node:path';

import { PLATFORM_NAME, PLUGIN_NAME, readSettings } from './config.js';
import { capabilitiesOf, HueClient } from './hue-client.js';
import { SunriseRun } from './run.js';
import { activeStart, nextStart } from './schedule.js';
import { StateStore } from './state.js';

/** @typedef {import('homebridge').API} API */
/** @typedef {import('homebridge').Logging} Logging */
/** @typedef {import('homebridge').PlatformAccessory} PlatformAccessory */
/** @typedef {import('homebridge').PlatformConfig} PlatformConfig */
/** @typedef {import('./config.js').Alarm} Alarm */
/** @typedef {'armed' | 'skip' | 'now'} Role */

/** A scheduled sunrise starts if it is noticed within this long of its start time. */
const LATE_START_MS = 60 * 1000;
/** After the bridge couldn't be reached, try again this much later. */
const RETRY_MS = 15 * 1000;

/**
 * @typedef {{
 *   alarm: Alarm,
 *   run: SunriseRun | null,
 *   pending: { startMs: number, manual: boolean, resume: boolean, lightIds?: string[] } | null,
 *   retryAt: number,
 *   switches: Partial<Record<Role, import('homebridge').Service>>,
 * }} AlarmRuntime
 */

export class SunriseLightsPlatform {
  /**
   * @param {Logging} log
   * @param {PlatformConfig} config
   * @param {API} api
   */
  constructor(log, config, api) {
    this.log = log;
    this.api = api;
    this.settings = readSettings(config ?? {}, log);
    /** @type {Map<string, PlatformAccessory>} */
    this.cached = new Map();
    /** @type {Map<string, AlarmRuntime>} */
    this.runtimes = new Map();
    /** @type {HueClient | null} */
    this.client = null;
    /** @type {(() => void) | null} */
    this.closeStream = null;
    /** @type {NodeJS.Timeout | null} */
    this.loop = null;
    this.firstCheck = true;
    this.state = new StateStore(path.join(api.user.storagePath(), 'sunrise-lights', 'state.json'), log);

    api.on('didFinishLaunching', () => this.launch());
    api.on('shutdown', () => this.shutdown());
  }

  /** Homebridge hands back the accessories it cached from the last run. @param {PlatformAccessory} accessory */
  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  launch() {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const { bridge } = this.settings;
    if (bridge.host && bridge.applicationKey && bridge.certificateSha256) {
      this.client = new HueClient({ ...bridge, log: this.log });
      this.closeStream = this.client.openEventStream((events) => {
        for (const rt of this.runtimes.values()) rt.run?.handleEvents(events);
      });
    } else {
      this.log.warn('Not paired with a Hue bridge yet: open the plugin settings and press "Pair with Hue bridge".');
    }

    for (const alarm of this.settings.alarms) {
      /** @type {AlarmRuntime} */
      const rt = { alarm, run: null, pending: null, retryAt: 0, switches: {} };
      this.runtimes.set(alarm.key, rt);
      this.setUpSwitch(rt, 'armed', alarm.name);
      this.setUpSwitch(rt, 'skip', `Skip next ${alarm.name}`);
      this.setUpSwitch(rt, 'now', `${alarm.name} now`);
      const days = [...alarm.schedule.days].join(', ') || 'no days';
      this.log.info(
        `${alarm.name}: ${alarm.startTime} (${tz}) on ${days}, ${alarm.schedule.durationMs / 60000} min, ` +
          `${alarm.lightIds.length} light(s), ending at ${alarm.endKelvin} K and ${alarm.endBrightness}%`,
      );

      // A run that was going when Homebridge stopped carries on where the curve is now.
      const record = this.state.get(alarm.key).run;
      if (record) {
        const startMs = Date.parse(record.start);
        if (Date.now() < startMs + record.durationMs) {
          rt.pending = { startMs, manual: record.manual, resume: true, lightIds: record.lights };
        } else {
          this.state.update(alarm.key, { run: null });
        }
      }
    }
    this.state.retain(new Set(this.runtimes.keys()));

    const wanted = new Set();
    for (const rt of this.runtimes.values()) {
      for (const role of /** @type {Role[]} */ (['armed', 'skip', 'now'])) wanted.add(this.uuidFor(rt.alarm, role));
    }
    const stale = [...this.cached.values()].filter((a) => !wanted.has(a.UUID));
    if (stale.length > 0) this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);

    this.loop = setInterval(() => this.check(), 1000);
    this.check();
  }

  shutdown() {
    if (this.loop) clearInterval(this.loop);
    for (const rt of this.runtimes.values()) {
      if (rt.run) {
        const record = this.state.get(rt.alarm.key).run;
        if (record) this.state.update(rt.alarm.key, { run: { ...record, lights: rt.run.controlledIds } });
        rt.run.halt();
      }
    }
    this.closeStream?.();
    this.client?.close();
  }

  /** @param {Alarm} alarm @param {Role} role */
  uuidFor(alarm, role) {
    return this.api.hap.uuid.generate(`${PLUGIN_NAME}:${alarm.key}:${role}`);
  }

  /**
   * @param {AlarmRuntime} rt
   * @param {Role} role
   * @param {string} displayName
   */
  setUpSwitch(rt, role, displayName) {
    const { Service, Characteristic } = this.api.hap;
    const uuid = this.uuidFor(rt.alarm, role);
    let accessory = this.cached.get(uuid);
    const isNew = !accessory;
    if (!accessory) accessory = new this.api.platformAccessory(displayName, uuid);
    accessory.context = { alarm: rt.alarm.key, role };

    accessory
      .getService(Service.AccessoryInformation)
      ?.setCharacteristic(Characteristic.Manufacturer, 'Sunrise Lights')
      .setCharacteristic(Characteristic.Model, { armed: 'Alarm', skip: 'Skip next', now: 'Sunrise now' }[role])
      .setCharacteristic(Characteristic.SerialNumber, uuid.slice(0, 8));

    const service = accessory.getService(Service.Switch) ?? accessory.addService(Service.Switch, displayName);
    service.setCharacteristic(Characteristic.Name, displayName);
    const on = service.getCharacteristic(Characteristic.On);
    on.onGet(() => this.switchValue(rt, role));
    on.onSet((value) => this.setSwitch(rt, role, Boolean(value)));
    rt.switches[role] = service;

    if (isNew) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    } else if (accessory.displayName !== displayName) {
      accessory.displayName = displayName;
      this.api.updatePlatformAccessories([accessory]);
    } else {
      this.api.updatePlatformAccessories([accessory]);
    }
  }

  /** @param {AlarmRuntime} rt @param {Role} role */
  switchValue(rt, role) {
    const st = this.state.get(rt.alarm.key);
    if (role === 'armed') return st.armed;
    if (role === 'skip') return st.skipStart !== null;
    return rt.run !== null || rt.pending !== null;
  }

  /** @param {AlarmRuntime} rt @param {Role} role */
  pushSwitch(rt, role) {
    rt.switches[role]?.updateCharacteristic(this.api.hap.Characteristic.On, this.switchValue(rt, role));
  }

  /** @param {AlarmRuntime} rt @param {Role} role @param {boolean} value */
  setSwitch(rt, role, value) {
    const { alarm } = rt;
    if (role === 'armed') {
      this.state.update(alarm.key, { armed: value });
      this.log.info(`${alarm.name}: ${value ? 'armed' : 'disarmed'}`);
      if (!value && rt.run && !this.state.get(alarm.key).run?.manual) this.stopRun(rt);
    } else if (role === 'skip') {
      if (value) {
        const next = nextStart(alarm.schedule, new Date());
        if (!next) {
          this.log.info(`${alarm.name}: no sunrise is scheduled, so there's nothing to skip`);
          setTimeout(() => this.pushSwitch(rt, 'skip'), 500);
          return;
        }
        this.state.update(alarm.key, { skipStart: next.toISOString() });
        const when = next.toLocaleString('en-CA', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
        this.log.info(`${alarm.name}: skipping the sunrise on ${when}`);
      } else {
        this.state.update(alarm.key, { skipStart: null });
        this.log.info(`${alarm.name}: no longer skipping the next sunrise`);
      }
    } else if (value) {
      if (!rt.run && !rt.pending) {
        this.log.info(`${alarm.name}: starting a sunrise now`);
        rt.pending = { startMs: Date.now(), manual: true, resume: false };
        this.tryStart(rt);
      }
    } else if (rt.run || rt.pending) {
      this.log.info(`${alarm.name}: sunrise stopped from HomeKit`);
      this.stopRun(rt);
    }
  }

  /** @param {AlarmRuntime} rt */
  stopRun(rt) {
    rt.pending = null;
    if (rt.run) rt.run.stop();
    else this.state.update(rt.alarm.key, { run: null });
    this.pushSwitch(rt, 'now');
  }

  /** Runs every second: starts sunrises that are due and retries ones that are waiting for the bridge. */
  check() {
    const now = new Date();
    const firstCheck = this.firstCheck;
    this.firstCheck = false;
    for (const rt of this.runtimes.values()) {
      const { alarm } = rt;
      if (rt.pending) {
        if (Date.now() >= rt.retryAt) this.tryStart(rt);
        continue;
      }
      if (rt.run) continue;

      const st = this.state.get(alarm.key);
      if (st.skipStart && Date.parse(st.skipStart) + alarm.schedule.durationMs < now.getTime()) {
        this.state.update(alarm.key, { skipStart: null });
        this.pushSwitch(rt, 'skip');
      }

      const start = activeStart(alarm.schedule, now);
      if (!start) continue;
      const startIso = start.toISOString();
      if (st.handledStart === startIso) continue;

      this.state.update(alarm.key, { handledStart: startIso });
      if (st.skipStart === startIso) {
        this.log.info(`${alarm.name}: skipped this morning's sunrise, as asked`);
        this.state.update(alarm.key, { skipStart: null });
        this.pushSwitch(rt, 'skip');
      } else if (!st.armed) {
        this.log.debug(`${alarm.name}: disarmed, so no sunrise at ${alarm.startTime}`);
      } else if (alarm.lightIds.length === 0) {
        this.log.warn(`${alarm.name}: due now, but no lights are chosen`);
      } else if (now.getTime() - start.getTime() <= LATE_START_MS || firstCheck) {
        rt.pending = { startMs: start.getTime(), manual: false, resume: false };
        this.tryStart(rt);
      } else {
        this.log.debug(`${alarm.name}: armed in the middle of a sunrise window, so it waits for the next one`);
      }
    }
  }

  /** @param {AlarmRuntime} rt */
  async tryStart(rt) {
    const pending = rt.pending;
    if (!pending || rt.run) return;
    const { alarm } = rt;
    if (Date.now() >= pending.startMs + alarm.schedule.durationMs) {
      rt.pending = null;
      this.state.update(alarm.key, { run: null });
      this.pushSwitch(rt, 'now');
      return;
    }
    if (!this.client) {
      this.log.warn(`${alarm.name}: can't start, the plugin isn't paired with a Hue bridge`);
      rt.pending = null;
      this.pushSwitch(rt, 'now');
      return;
    }
    rt.retryAt = Number.POSITIVE_INFINITY; // no second attempt while this one is out
    let lights;
    try {
      lights = await this.client.list('light');
    } catch (err) {
      this.log.warn(`${alarm.name}: couldn't reach the Hue bridge (${String(err)}); trying again in ${RETRY_MS / 1000} s`);
      rt.retryAt = Date.now() + RETRY_MS;
      return;
    }
    if (rt.pending !== pending) return; // stopped meanwhile

    const byId = new Map(lights.map((l) => [l.id, l]));
    const ids = pending.lightIds ?? alarm.lightIds;
    /** @type {Array<{ id: string, name: string, caps: import('./curve.js').LightCapabilities }>} */
    const chosen = [];
    for (const id of ids) {
      const light = byId.get(id);
      if (!light) {
        this.log.warn(`${alarm.name}: light ${id} isn't on the Hue bridge any more; choose the lights again in the settings`);
        continue;
      }
      const name = light.metadata?.name ?? id;
      const isOn = light.on?.on === true;
      if (pending.resume && !isOn) {
        this.log.info(`${alarm.name}: ${name} was switched off while Homebridge restarted, so the sunrise leaves it alone`);
        continue;
      }
      if (!pending.resume && !pending.manual && isOn && alarm.ifAlreadyOn === 'skip') {
        this.log.info(`${alarm.name}: ${name} is already on, so the sunrise leaves it alone`);
        continue;
      }
      chosen.push({ id, name, caps: capabilitiesOf(light) });
    }
    if (chosen.length === 0) {
      this.log.info(`${alarm.name}: no lights to fade`);
      rt.pending = null;
      this.state.update(alarm.key, { run: null });
      this.pushSwitch(rt, 'now');
      return;
    }

    const client = this.client;
    const sink = this.settings.dryRun
      ? {
          setLight: async (/** @type {string} */ id, /** @type {Record<string, unknown>} */ body) => {
            this.log.info(`[dry run] ${alarm.name}: ${id} ← ${JSON.stringify(body)}`);
          },
        }
      : client;
    const run = new SunriseRun({
      name: alarm.name,
      sink,
      log: this.log,
      startMs: pending.startMs,
      durationMs: alarm.schedule.durationMs,
      tickMs: this.settings.tickMs,
      keyframes: alarm.keyframes,
      endKelvin: alarm.endKelvin,
      endBrightness: alarm.endBrightness,
      lights: chosen,
      resume: pending.resume,
      onEnd: (reason) => {
        if (rt.run === run) rt.run = null;
        this.state.update(alarm.key, { run: null });
        this.pushSwitch(rt, 'now');
        if (reason === 'finished') this.log.info(`${alarm.name}: sunrise finished`);
      },
    });
    rt.pending = null;
    rt.run = run;
    this.state.update(alarm.key, {
      run: {
        start: new Date(pending.startMs).toISOString(),
        durationMs: alarm.schedule.durationMs,
        manual: pending.manual,
        lights: chosen.map((l) => l.id),
      },
    });
    const minutesIn = Math.max(0, Math.round((Date.now() - pending.startMs) / 60000));
    this.log.info(
      `${alarm.name}: ${pending.resume ? 'resuming' : 'starting'} the sunrise on ${chosen.map((l) => l.name).join(', ')}` +
        (minutesIn > 0 ? ` (${minutesIn} min in)` : ''),
    );
    run.start();
    this.pushSwitch(rt, 'now');
  }
}
