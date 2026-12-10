// @ts-check
// Switch states and runs in progress, kept in a JSON file in Homebridge's storage
// folder so they survive restarts.

import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {{
 *   start: string,
 *   durationMs: number,
 *   manual: boolean,
 *   lights: string[],
 * }} RunRecord
 *
 * @typedef {{
 *   armed: boolean,
 *   skipStart: string | null,
 *   handledStart: string | null,
 *   run: RunRecord | null,
 * }} AlarmState
 */

/** @returns {AlarmState} */
function defaults() {
  return { armed: true, skipStart: null, handledStart: null, run: null };
}

export class StateStore {
  /** @param {string} file @param {import('./hue-client.js').Logger} log */
  constructor(file, log) {
    this.file = file;
    this.log = log;
    /** @type {Record<string, AlarmState>} */
    this.alarms = {};
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw.alarms === 'object') this.alarms = raw.alarms;
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') {
        log.warn(`Couldn't read ${file}, starting with defaults: ${String(err)}`);
      }
    }
  }

  /** @param {string} key */
  get(key) {
    return { ...defaults(), ...this.alarms[key] };
  }

  /** @param {string} key @param {Partial<AlarmState>} patch */
  update(key, patch) {
    this.alarms[key] = { ...this.get(key), ...patch };
    this.save();
    return this.alarms[key];
  }

  /** Forgets alarms that are no longer configured. @param {Set<string>} keys */
  retain(keys) {
    let changed = false;
    for (const key of Object.keys(this.alarms)) {
      if (!keys.has(key)) {
        delete this.alarms[key];
        changed = true;
      }
    }
    if (changed) this.save();
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ alarms: this.alarms }, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      this.log.warn(`Couldn't save ${this.file}: ${String(err)}`);
    }
  }
}
