// @ts-check
// Reads and checks the plugin's config block (config.schema.json describes it).

import { DEFAULT_END_KELVIN, buildKeyframes, whiteKeyframe } from './curve.js';
import { WEEKDAYS, parseTime } from './schedule.js';

export const PLUGIN_NAME = 'homebridge-sunrise-lights';
export const PLATFORM_NAME = 'SunriseLights';

/** @typedef {import('./schedule.js').Weekday} Weekday */
/** @typedef {import('./schedule.js').Schedule} Schedule */
/** @typedef {import('./curve.js').ColourKeyframe} ColourKeyframe */

/**
 * @typedef {{
 *   key: string,
 *   name: string,
 *   schedule: Schedule,
 *   startTime: string,
 *   lightIds: string[],
 *   endKelvin: number,
 *   endBrightness: number,
 *   ifAlreadyOn: 'skip' | 'takeover',
 *   keyframes: ColourKeyframe[],
 * }} Alarm
 *
 * @typedef {{
 *   bridge: { host: string, applicationKey: string, certificateSha256: string },
 *   tickMs: number,
 *   dryRun: boolean,
 *   alarms: Alarm[],
 * }} PluginSettings
 */

/**
 * @param {number} value @param {number} min @param {number} max @param {number} fallback
 */
function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * HomeKit names may hold letters, digits, spaces and a few punctuation marks, and
 * must start and end with a letter or digit.
 * @param {string} name
 */
export function homeKitName(name) {
  const cleaned = name
    .replace(/[^\p{L}\p{N} '.,-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  return cleaned || 'Sunrise';
}

/**
 * @param {Record<string, any>} config the platform block from Homebridge's config.json
 * @param {import('./hue-client.js').Logger} log
 * @returns {PluginSettings}
 */
export function readSettings(config, log) {
  const bridge = {
    host: String(config.bridge?.host ?? '').trim(),
    applicationKey: String(config.bridge?.applicationKey ?? '').trim(),
    certificateSha256: String(config.bridge?.certificateSha256 ?? '').trim(),
  };
  const tickMs = clampNumber(config.tickSeconds ?? 10, 2, 60, 10) * 1000;

  /** @type {ColourKeyframe[]} */
  const customKeyframes = [];
  for (const k of Array.isArray(config.keyframes) ? config.keyframes : []) {
    const at = Number(k?.at);
    const brightness = Number(k?.brightness);
    const kelvin = k?.kelvin === undefined || k?.kelvin === null || k?.kelvin === '' ? NaN : Number(k.kelvin);
    const x = Number(k?.x);
    const y = Number(k?.y);
    const hasColour = Number.isFinite(kelvin) || (Number.isFinite(x) && Number.isFinite(y));
    if (!Number.isFinite(at) || !Number.isFinite(brightness) || !hasColour || at < 0 || at >= 100) {
      log.warn(`Ignoring a custom keyframe that isn't complete or isn't before 100%: ${JSON.stringify(k)}`);
      continue;
    }
    const bri = Math.min(100, Math.max(1, brightness));
    customKeyframes.push(
      Number.isFinite(kelvin)
        ? whiteKeyframe(at / 100, Math.min(6500, Math.max(2000, kelvin)), bri)
        : { at: at / 100, xy: { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) }, brightness: bri },
    );
  }

  /** @type {Alarm[]} */
  const alarms = [];
  const usedKeys = new Set();
  for (const [index, raw] of (Array.isArray(config.alarms) ? config.alarms : []).entries()) {
    const name = homeKitName(String(raw?.name ?? `Sunrise ${index + 1}`));
    const time = parseTime(raw?.startTime);
    if (!time) {
      log.warn(`${name}: start time "${raw?.startTime}" isn't a 24-hour HH:MM time, so this alarm is off`);
      continue;
    }
    const durationMinutes = clampNumber(raw?.durationMinutes ?? 30, 1, 180, 30);
    const days = new Set(
      (Array.isArray(raw?.days) ? raw.days : [])
        .map((/** @type {unknown} */ d) => String(d).toLowerCase().slice(0, 3))
        .filter((/** @type {string} */ d) => /** @type {readonly string[]} */ (WEEKDAYS).includes(d)),
    );
    if (days.size === 0) log.warn(`${name}: no weekdays chosen, so it only runs from its "now" switch`);
    const lightIds = (Array.isArray(raw?.lights) ? raw.lights : [])
      .map((/** @type {any} */ l) => (typeof l === 'string' ? l : l?.id))
      .filter((/** @type {unknown} */ id) => typeof id === 'string' && id.length > 0);
    if (lightIds.length === 0) log.warn(`${name}: no lights chosen yet`);
    let key = name.toLowerCase();
    for (let n = 2; usedKeys.has(key); n += 1) key = `${name.toLowerCase()} ${n}`;
    usedKeys.add(key);
    const endKelvin = clampNumber(raw?.endColorTemperatureK ?? DEFAULT_END_KELVIN, 2000, 6500, DEFAULT_END_KELVIN);
    const endBrightness = clampNumber(raw?.endBrightness ?? 100, 1, 100, 100);
    alarms.push({
      key,
      name: key === name.toLowerCase() ? name : `${name} ${key.slice(name.length + 1)}`,
      startTime: `${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}`,
      schedule: {
        hour: time.hour,
        minute: time.minute,
        durationMs: durationMinutes * 60 * 1000,
        days: /** @type {Set<Weekday>} */ (days),
      },
      lightIds: [...new Set(lightIds)],
      endKelvin,
      endBrightness,
      ifAlreadyOn: raw?.ifAlreadyOn === 'takeover' ? 'takeover' : 'skip',
      keyframes: buildKeyframes({ endKelvin, endBrightness, keyframes: customKeyframes }),
    });
  }

  return { bridge, tickMs, dryRun: config.dryRun === true, alarms };
}
