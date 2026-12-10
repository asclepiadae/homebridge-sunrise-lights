import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.TZ = 'America/Edmonton';
const { activeStart, nextStart, parseTime } = await import('../src/schedule.js');

const weekdays = (durationMin = 30, hour = 6, minute = 30, days = ['mon', 'tue', 'wed', 'thu', 'fri']) => ({
  hour, minute, durationMs: durationMin * 60000, days: new Set(days),
});

test('parses 24-hour times', () => {
  assert.deepEqual(parseTime('06:30'), { hour: 6, minute: 30 });
  assert.deepEqual(parseTime('6:05'), { hour: 6, minute: 5 });
  assert.equal(parseTime('24:00'), null);
  assert.equal(parseTime('6.30'), null);
  assert.equal(parseTime(undefined), null);
});

test('the next start skips days the alarm does not repeat on', () => {
  // Friday 2026-12-04 07:00 local: the next weekday start is Monday 2026-12-07 06:30.
  const next = nextStart(weekdays(), new Date(2026, 11, 4, 7, 0));
  assert.equal(next.toString(), new Date(2026, 11, 7, 6, 30).toString());
  // Before the start on a weekday, it's today.
  assert.equal(nextStart(weekdays(), new Date(2026, 11, 3, 6, 0)).getDate(), 3);
  assert.equal(nextStart({ ...weekdays(), days: new Set() }, new Date()), null);
});

test('a sunrise is active from its start until the end of its duration', () => {
  const s = weekdays();
  assert.equal(activeStart(s, new Date(2026, 11, 3, 6, 29, 59)), null);
  assert.equal(activeStart(s, new Date(2026, 11, 3, 6, 30)).getMinutes(), 30);
  assert.ok(activeStart(s, new Date(2026, 11, 3, 6, 59, 59)));
  assert.equal(activeStart(s, new Date(2026, 11, 3, 7, 0)), null);
  // Saturday: not a weekday alarm.
  assert.equal(activeStart(s, new Date(2026, 11, 5, 6, 40)), null);
});

test('a sunrise that starts before midnight is still active after it', () => {
  const s = weekdays(60, 23, 30, ['thu']);
  const start = activeStart(s, new Date(2026, 11, 4, 0, 15)); // Friday 00:15
  assert.ok(start);
  assert.equal(start.getDate(), 3);
});

test('daylight saving time: spring forward moves a skipped start an hour later, fall back runs once', () => {
  // 2026-03-08 is the spring-forward Sunday in Edmonton: 02:00 becomes 03:00.
  const s = weekdays(30, 2, 30, ['sun']);
  const next = nextStart(s, new Date(2026, 2, 8, 0, 0));
  assert.equal(next.getDate(), 8);
  assert.equal(next.getHours(), 3);
  // 2026-11-01 is the fall-back Sunday: 01:30 happens twice; the alarm runs at the first.
  const f = weekdays(20, 1, 30, ['sun']);
  const first = nextStart(f, new Date(2026, 10, 1, 0, 0));
  const second = nextStart(f, new Date(first.getTime() + 1));
  assert.ok(second.getTime() - first.getTime() > 6 * 24 * 3600 * 1000, 'next run is a week later, not an hour later');
});
