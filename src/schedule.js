// @ts-check
// When an alarm's sunrises happen. Times are local wall-clock times in the
// process's time zone (the TZ environment variable), so daylight saving time is
// handled by the JavaScript Date: on the spring-forward day a start time inside
// the skipped hour moves an hour later, and on the fall-back day an ambiguous
// start time happens once.

export const WEEKDAYS = /** @type {const} */ (['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);

/** @typedef {typeof WEEKDAYS[number]} Weekday */

/**
 * @typedef {{
 *   hour: number,
 *   minute: number,
 *   durationMs: number,
 *   days: ReadonlySet<Weekday>,
 * }} Schedule
 */

/**
 * Parses "HH:MM" (24 h). Returns null when it isn't a valid time.
 * @param {unknown} value
 * @returns {{ hour: number, minute: number } | null}
 */
export function parseTime(value) {
  if (typeof value !== 'string') return null;
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!m) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

/**
 * The start of the sunrise on the calendar day of `day` (local time), or null
 * if the alarm doesn't repeat on that weekday.
 * @param {Schedule} schedule
 * @param {Date} day
 * @returns {Date | null}
 */
export function startOnDay(schedule, day) {
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), schedule.hour, schedule.minute, 0, 0);
  // The weekday is that of the calendar day asked for, even when DST moved the
  // start time (a 02:30 start on the spring-forward day is still that day).
  const weekday = WEEKDAYS[new Date(day.getFullYear(), day.getMonth(), day.getDate(), 12).getDay()];
  return schedule.days.has(weekday) ? start : null;
}

/**
 * The start of the sunrise that is running at `now` (start <= now < end), or null.
 * A sunrise that started yesterday evening can still be running after midnight.
 * @param {Schedule} schedule
 * @param {Date} now
 * @returns {Date | null}
 */
export function activeStart(schedule, now) {
  for (let back = 0; back <= 1; back += 1) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, 12);
    const start = startOnDay(schedule, day);
    if (start && start.getTime() <= now.getTime() && now.getTime() < start.getTime() + schedule.durationMs) {
      return start;
    }
  }
  return null;
}

/**
 * The next start strictly after `now`, or null if the alarm has no weekdays.
 * @param {Schedule} schedule
 * @param {Date} now
 * @returns {Date | null}
 */
export function nextStart(schedule, now) {
  for (let ahead = 0; ahead <= 7; ahead += 1) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ahead, 12);
    const start = startOnDay(schedule, day);
    if (start && start.getTime() > now.getTime()) return start;
  }
  return null;
}
