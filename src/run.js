// @ts-check
// One sunrise in progress: sends each light its next point on the curve every
// tick, and lets go of a light as soon as someone changes it by hand.

import { dist, finalTargetFor, targetFor } from './curve.js';
import { lightBody } from './hue-client.js';

/** @typedef {import('./curve.js').ColourKeyframe} ColourKeyframe */
/** @typedef {import('./curve.js').LightCapabilities} LightCapabilities */
/** @typedef {import('./curve.js').LightTarget} LightTarget */
/** @typedef {import('./hue-client.js').HueEvent} HueEvent */
/** @typedef {import('./hue-client.js').Logger} Logger */

/**
 * @typedef {{
 *   setLight: (id: string, body: Record<string, unknown>) => Promise<unknown>,
 * }} LightSink
 */

/**
 * @typedef {{
 *   id: string,
 *   name: string,
 *   caps: LightCapabilities,
 *   recent: LightTarget[],
 *   started: boolean,
 *   graceUntil: number,
 *   overridden: boolean,
 *   failures: number,
 * }} RunLight
 */

/** Brightness tolerance (percentage points) when telling our changes from a person's. */
const BRIGHTNESS_TOLERANCE = 3;
/** Colour tolerance (CIE xy distance). */
const XY_TOLERANCE = 0.03;
/** Colour temperature tolerance (mirek). */
const MIREK_TOLERANCE = 10;
/** Events this soon after a light's first command are ignored: it is still switching on. */
const GRACE_MS = 3000;

export class SunriseRun {
  /**
   * @param {{
   *   name: string,
   *   sink: LightSink,
   *   log: Logger,
   *   startMs: number,
   *   durationMs: number,
   *   tickMs: number,
   *   keyframes: ColourKeyframe[],
   *   endKelvin: number,
   *   endBrightness: number,
   *   lights: Array<{ id: string, name: string, caps: LightCapabilities }>,
   *   resume?: boolean,
   *   now?: () => number,
   *   onEnd?: (reason: 'finished' | 'stopped' | 'overridden') => void,
   * }} options
   */
  constructor(options) {
    this.name = options.name;
    this.sink = options.sink;
    this.log = options.log;
    this.startMs = options.startMs;
    this.durationMs = Math.max(1000, options.durationMs);
    this.endMs = this.startMs + this.durationMs;
    this.tickMs = Math.max(1000, options.tickMs);
    this.keyframes = options.keyframes;
    this.endKelvin = options.endKelvin;
    this.endBrightness = options.endBrightness;
    this.resume = options.resume ?? false;
    this.now = options.now ?? (() => Date.now());
    this.onEnd = options.onEnd ?? (() => {});
    /** @type {RunLight[]} */
    this.lights = options.lights.map((l) => ({
      ...l,
      recent: [],
      started: false,
      graceUntil: 0,
      overridden: false,
      failures: 0,
    }));
    /** @type {NodeJS.Timeout | null} */
    this.timer = null;
    this.active = false;
    this.finalSent = false;
  }

  /** The ids of the lights this run still controls. */
  get controlledIds() {
    return this.lights.filter((l) => !l.overridden).map((l) => l.id);
  }

  start() {
    this.active = true;
    this.step();
  }

  /** Stops the run and leaves the lights as they are. */
  stop() {
    this.finish('stopped');
  }

  /**
   * Stops the timers without ending the run, for a Homebridge shutdown: the run
   * is still on record and resumes after the restart.
   */
  halt() {
    this.active = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** @param {'finished' | 'stopped' | 'overridden'} reason */
  finish(reason) {
    if (!this.active) return;
    this.active = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.onEnd(reason);
  }

  /**
   * Sends every light its next point, then schedules the next tick. Ticks are
   * aligned to the start time, and each command's transition lasts until the next
   * tick, so the bulbs fade continuously.
   */
  step() {
    if (!this.active) return;
    const now = this.now();
    if (now >= this.endMs) {
      if (!this.finalSent) this.sendFinal(0);
      this.finish('finished');
      return;
    }
    const nextTick = Math.min(this.endMs, this.startMs + (Math.floor((now - this.startMs) / this.tickMs) + 1) * this.tickMs);
    const isLast = nextTick >= this.endMs;
    let switchedOn = false;
    if (isLast) {
      this.sendFinal(this.endMs - now);
    } else {
      const tNow = (now - this.startMs) / this.durationMs;
      const tNext = (nextTick - this.startMs) / this.durationMs;
      for (const light of this.lights) {
        if (light.overridden || light.caps.kind === 'onoff') continue;
        if (!light.started && !this.resume) {
          // First command: on, at the curve's current point, straight away.
          const target = targetFor(this.keyframes, light.caps, tNow);
          this.send(light, target, { on: true, durationMs: 0 });
          light.started = true;
          light.graceUntil = now + GRACE_MS;
          switchedOn = true;
        } else if (!light.started) {
          // Resuming after a restart: the light is already on and fading, so carry
          // on towards the next tick's point.
          const target = targetFor(this.keyframes, light.caps, tNext);
          this.send(light, target, { on: true, durationMs: nextTick - now });
          light.started = true;
          light.graceUntil = now + GRACE_MS;
        } else {
          const target = targetFor(this.keyframes, light.caps, tNext);
          this.send(light, target, { durationMs: nextTick - now });
        }
      }
    }
    // Lights that were just switched on start fading a second later rather than
    // waiting a whole tick at the first point.
    const delay = switchedOn ? Math.min(1000, nextTick - now) : nextTick - now;
    this.timer = setTimeout(() => this.step(), Math.max(50, delay));
  }

  /** @param {number} durationMs */
  sendFinal(durationMs) {
    this.finalSent = true;
    for (const light of this.lights) {
      if (light.overridden) continue;
      const target = finalTargetFor(light.caps, { endKelvin: this.endKelvin, endBrightness: this.endBrightness });
      this.send(light, target, { on: light.started ? undefined : true, durationMs });
      if (!light.started) light.graceUntil = this.now() + GRACE_MS;
      light.started = true;
    }
  }

  /**
   * @param {RunLight} light
   * @param {LightTarget} target
   * @param {{ on?: boolean, durationMs?: number }} extra
   */
  send(light, target, extra) {
    light.recent = [...light.recent.slice(-2), target];
    this.sink.setLight(light.id, lightBody(target, extra)).then(
      () => {
        light.failures = 0;
      },
      (/** @type {Error} */ err) => {
        light.failures += 1;
        if (light.failures === 1) this.log.warn(`${this.name}: couldn't set ${light.name}: ${err.message}`);
        else this.log.debug(`${this.name}: couldn't set ${light.name} (${light.failures} times): ${err.message}`);
      },
    );
  }

  /**
   * Looks at the bridge's change events for our lights. A change that doesn't
   * match what the run sent means a person (or another app) took over the light.
   * @param {HueEvent[]} events
   */
  handleEvents(events) {
    if (!this.active) return;
    const now = this.now();
    for (const event of events) {
      if (event.type !== 'update') continue;
      for (const item of event.data ?? []) {
        if (item.type !== 'light') continue;
        const light = this.lights.find((l) => l.id === item.id);
        if (!light || light.overridden || !light.started || now < light.graceUntil) continue;
        const reason = this.manualChange(light, item);
        if (reason) {
          light.overridden = true;
          this.log.info(`${this.name}: ${light.name} was ${reason}, so the sunrise leaves it alone now`);
        }
      }
    }
    if (this.lights.length > 0 && this.lights.every((l) => l.overridden)) {
      this.log.info(`${this.name}: every light was changed by hand, so the sunrise stops`);
      this.finish('overridden');
    }
  }

  /**
   * @param {RunLight} light
   * @param {Record<string, any>} item a partial light resource from the event stream
   * @returns {string | null} why it looks like a manual change, or null
   */
  manualChange(light, item) {
    if (item.on && item.on.on === false) return 'switched off';
    const recent = light.recent;
    if (recent.length === 0) return null;
    const last = recent[recent.length - 1];

    const bri = item.dimming?.brightness;
    if (typeof bri === 'number') {
      const values = recent.map((t) => t.brightness).filter((b) => b !== undefined);
      if (values.length > 0) {
        const lo = Math.min(...values) - BRIGHTNESS_TOLERANCE;
        const hi = Math.max(...values) + BRIGHTNESS_TOLERANCE;
        if (bri < lo || bri > hi) return `dimmed to ${Math.round(bri)}%`;
      }
    }

    // In white mode the bridge also reports the xy of that white, which is not a
    // colour of ours; the colour temperature check below covers it.
    const xy = item.color?.xy;
    if (xy && (last.xy !== undefined || item.color_temperature?.mirek_valid === false)) {
      const points = recent.map((t) => t.xy).filter((p) => p !== undefined);
      if (points.length === 0) return 'set to a colour';
      let nearest = Infinity;
      for (let i = 0; i < points.length; i += 1) {
        const a = points[i];
        const b = points[Math.min(points.length - 1, i + 1)];
        nearest = Math.min(nearest, distToSegment(xy, a, b));
      }
      if (nearest > XY_TOLERANCE) return 'set to another colour';
    }

    const ct = item.color_temperature;
    if (ct && typeof ct.mirek === 'number' && ct.mirek_valid !== false) {
      if (last.mirek === undefined && last.xy) return 'set to white';
      const values = recent.map((t) => t.mirek).filter((m) => m !== undefined);
      if (values.length > 0) {
        const lo = Math.min(...values) - MIREK_TOLERANCE;
        const hi = Math.max(...values) + MIREK_TOLERANCE;
        if (ct.mirek < lo || ct.mirek > hi) return 'set to another white';
      }
    }
    return null;
  }
}

/**
 * @param {import('./curve.js').XY} p
 * @param {import('./curve.js').XY} a
 * @param {import('./curve.js').XY} b
 */
function distToSegment(p, a, b) {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const len2 = abx * abx + aby * aby;
  const f = len2 === 0 ? 0 : Math.min(1, Math.max(0, ((p.x - a.x) * abx + (p.y - a.y) * aby) / len2));
  return dist(p, { x: a.x + abx * f, y: a.y + aby * f });
}
