import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dateFor,
  formatDateTimeLocal,
  getToday,
  getYesterday,
  inSameDay,
  inZone,
  parseDateTimeLocal,
  timeDateAndTime,
  timeDayMonYear,
  timeHourMinute,
  timeShortDate,
  today,
  utcOffsetLabel,
  yesterday,
  zoneOffsetMinutes,
  zonedWallTime,
} from './time';
import { matchesTimeZone, timeZoneOptions } from './timeZones';

// Zones far from wherever the tests run, on both sides of UTC, with
// half- and three-quarter-hour offsets, and with daylight saving.
const KIRITIMATI = 'Pacific/Kiritimati'; // UTC+14
const PAGO_PAGO = 'Pacific/Pago_Pago'; // UTC−11
const KOLKATA = 'Asia/Kolkata'; // UTC+5:30
const KATHMANDU = 'Asia/Kathmandu'; // UTC+5:45
const CHATHAM = 'Pacific/Chatham'; // UTC+12:45, +13:45 in summer
const NEW_YORK = 'America/New_York';
const LORD_HOWE = 'Australia/Lord_Howe'; // a half-hour daylight saving change

const utc = (iso: string) => Date.parse(`${iso}Z`);

test('a moment is shown in the chosen zone, whatever the machine', () => {
  const ts = utc('2026-03-04T15:07:30');
  assert.equal(timeHourMinute(ts, true, KIRITIMATI), '05:07');
  assert.equal(timeDayMonYear(ts, 'YYYY-MM-DD', KIRITIMATI), '2026-03-05');
  assert.equal(timeHourMinute(ts, true, PAGO_PAGO), '04:07');
  assert.equal(timeDayMonYear(ts, 'YYYY-MM-DD', PAGO_PAGO), '2026-03-04');
  assert.equal(timeHourMinute(ts, false, KOLKATA), '08:37 PM');
  assert.equal(timeHourMinute(ts, true, KATHMANDU), '20:52');
  assert.equal(timeHourMinute(ts, true, CHATHAM), '04:52');
  assert.equal(timeDayMonYear(ts, 'D MMM YYYY', CHATHAM), '5 Mar 2026');
  assert.equal(timeDateAndTime(ts, 'DD/MM/YYYY', true, KIRITIMATI), '05/03/2026 05:07');
  assert.equal(timeShortDate(ts, KIRITIMATI), 'Mar 5');
  assert.equal(timeShortDate(ts, PAGO_PAGO), 'Mar 4');
});

test('no zone is the system zone, as before the setting', () => {
  const ts = new Date(2026, 2, 4, 15, 7).getTime();
  assert.equal(timeHourMinute(ts, true, undefined), '15:07');
  assert.equal(timeDayMonYear(ts, 'YYYY-MM-DD', undefined), '2026-03-04');
  assert.equal(dateFor(2026, 3, 4, undefined), new Date(2026, 2, 4).getTime());
  assert.equal(formatDateTimeLocal(ts, undefined), '2026-03-04T15:07');
  assert.equal(parseDateTimeLocal('2026-03-04T15:07', undefined), ts);
});

test('an unknown zone falls back to the system zone', () => {
  const ts = new Date(2026, 2, 4, 15, 7).getTime();
  assert.equal(timeHourMinute(ts, true, 'Not/AZone'), '15:07');
});

test('daylight saving follows the zone data, not a fixed offset', () => {
  // New York springs forward on 8 March 2026 at 02:00 and falls back on
  // 1 November 2026 at 02:00.
  assert.equal(zoneOffsetMinutes(utc('2026-03-08T06:59'), NEW_YORK), -300);
  assert.equal(zoneOffsetMinutes(utc('2026-03-08T07:00'), NEW_YORK), -240);
  assert.equal(timeHourMinute(utc('2026-03-08T06:59'), true, NEW_YORK), '01:59');
  assert.equal(timeHourMinute(utc('2026-03-08T07:00'), true, NEW_YORK), '03:00');
  assert.equal(timeHourMinute(utc('2026-11-01T05:30'), true, NEW_YORK), '01:30');
  assert.equal(timeHourMinute(utc('2026-11-01T06:30'), true, NEW_YORK), '01:30');
  assert.equal(timeHourMinute(utc('2026-11-01T07:30'), true, NEW_YORK), '02:30');
  // Chatham moves 45 minutes to 1:45 ahead; Lord Howe by half an hour.
  assert.equal(zoneOffsetMinutes(utc('2026-07-01T00:00'), CHATHAM), 765);
  assert.equal(zoneOffsetMinutes(utc('2026-12-01T00:00'), CHATHAM), 825);
  assert.equal(zoneOffsetMinutes(utc('2026-07-01T00:00'), LORD_HOWE), 630);
  assert.equal(zoneOffsetMinutes(utc('2026-12-01T00:00'), LORD_HOWE), 660);
  assert.equal(utcOffsetLabel(utc('2026-12-01T00:00'), CHATHAM), 'UTC+13:45');
  assert.equal(utcOffsetLabel(utc('2026-12-01T00:00'), PAGO_PAGO), 'UTC−11:00');
  assert.equal(utcOffsetLabel(utc('2026-12-01T00:00'), 'UTC'), 'UTC');
});

test('a day starts at midnight in the zone, also on the day the clocks change', () => {
  assert.equal(dateFor(2026, 3, 5, KIRITIMATI), utc('2026-03-04T10:00'));
  assert.equal(dateFor(2026, 3, 4, PAGO_PAGO), utc('2026-03-04T11:00'));
  assert.equal(dateFor(2026, 3, 4, KATHMANDU), utc('2026-03-03T18:15'));
  assert.equal(dateFor(2026, 3, 8, NEW_YORK), utc('2026-03-08T05:00'));
  assert.equal(dateFor(2026, 3, 9, NEW_YORK), utc('2026-03-09T04:00'));
  assert.equal(dateFor(2026, 11, 1, NEW_YORK), utc('2026-11-01T04:00'));
  assert.equal(dateFor(2026, 11, 2, NEW_YORK), utc('2026-11-02T05:00'));
});

test('a skipped hour lands after the change, a repeated one is its first time', () => {
  // 02:30 does not happen on 8 March in New York: read with the offset from
  // before the change, it is 03:30 daylight time.
  assert.equal(zonedWallTime(NEW_YORK, 2026, 3, 8, 2, 30), utc('2026-03-08T07:30'));
  // 01:30 happens twice on 1 November: the first is daylight time.
  assert.equal(zonedWallTime(NEW_YORK, 2026, 11, 1, 1, 30), utc('2026-11-01T05:30'));
});

test('two moments are on the same day by the zone’s calendar', () => {
  // 09:00 and 11:00 UTC on 4 March: one day in UTC, two days at UTC+14 …
  const nine = utc('2026-03-04T09:00');
  const eleven = utc('2026-03-04T11:00');
  assert.equal(inSameDay(nine, eleven, 'UTC'), true);
  assert.equal(inSameDay(nine, eleven, KIRITIMATI), false);
  // … and also two at UTC−11.
  assert.equal(inSameDay(nine, eleven, PAGO_PAGO), false);
  // Half past midnight and 23:59 in Kolkata, eighteen and a half hours apart.
  assert.equal(inSameDay(utc('2026-03-03T19:00'), utc('2026-03-04T18:29'), KOLKATA), true);
  assert.equal(inSameDay(utc('2026-03-04T18:29'), utc('2026-03-04T18:30'), KOLKATA), false);
});

test('today and yesterday are the zone’s', (t) => {
  // It is 4 March 2026, 23:30 UTC: already 5 March at UTC+14, still
  // 4 March at UTC−11.
  t.mock.timers.enable({ apis: ['Date'], now: utc('2026-03-04T23:30') });
  const morningUtc = utc('2026-03-04T08:00'); // 4 March at UTC+14 (22:00)
  assert.equal(today(morningUtc, KIRITIMATI), false);
  assert.equal(yesterday(morningUtc, KIRITIMATI), true);
  assert.equal(today(morningUtc, PAGO_PAGO), false); // 3 March at UTC−11
  assert.equal(yesterday(morningUtc, PAGO_PAGO), true);
  assert.equal(today(utc('2026-03-04T12:00'), PAGO_PAGO), true);
  assert.equal(getToday(KIRITIMATI), utc('2026-03-04T10:00'));
  assert.equal(getYesterday(KIRITIMATI), utc('2026-03-03T10:00'));
  assert.equal(getToday(PAGO_PAGO), utc('2026-03-04T11:00'));
  assert.equal(getToday(KATHMANDU), utc('2026-03-04T18:15'));
});

test('yesterday across a daylight saving change is the whole day before', (t) => {
  // 9 March 2026, 12:00 in New York; 8 March had only 23 hours.
  t.mock.timers.enable({ apis: ['Date'], now: utc('2026-03-09T16:00') });
  assert.equal(getYesterday(NEW_YORK), utc('2026-03-08T05:00'));
  assert.equal(yesterday(utc('2026-03-08T05:00'), NEW_YORK), true);
  assert.equal(yesterday(utc('2026-03-08T04:59'), NEW_YORK), false);
  assert.equal(today(utc('2026-03-09T04:00'), NEW_YORK), true);
});

test('a date filter means the wall clock of the zone', () => {
  // "After 5 March 2026, 00:00" in each zone.
  assert.equal(parseDateTimeLocal('2026-03-05T00:00', KIRITIMATI), utc('2026-03-04T10:00'));
  assert.equal(parseDateTimeLocal('2026-03-05T00:00', PAGO_PAGO), utc('2026-03-05T11:00'));
  assert.equal(parseDateTimeLocal('2026-03-05T00:00', KATHMANDU), utc('2026-03-04T18:15'));
  assert.equal(parseDateTimeLocal('2026-03-08T02:30', NEW_YORK), utc('2026-03-08T07:30'));
  assert.equal(parseDateTimeLocal('2026-11-01T01:30', NEW_YORK), utc('2026-11-01T05:30'));
  assert.equal(parseDateTimeLocal('not a date', KOLKATA), undefined);
  assert.equal(parseDateTimeLocal('', KOLKATA), undefined);
  // What the input shows for a stored filter is the same wall clock back.
  [KIRITIMATI, PAGO_PAGO, KATHMANDU, CHATHAM, NEW_YORK].forEach((zone) => {
    const ts = parseDateTimeLocal('2026-03-05T00:00', zone);
    assert.equal(formatDateTimeLocal(ts, zone), '2026-03-05T00:00', zone);
  });
  assert.equal(formatDateTimeLocal(undefined, KOLKATA), '');
});

test('a zoned moment keeps working with dayjs arithmetic', () => {
  const ts = utc('2026-03-04T15:07:30');
  const zoned = inZone(ts, KATHMANDU);
  assert.equal(zoned.hour(), 20);
  assert.equal(zoned.minute(), 52);
  assert.equal(zoned.date(), 4);
});

test('the zones offered are known, with their offsets, and found by name', () => {
  const now = utc('2026-07-01T00:00');
  const options = timeZoneOptions(now);
  assert.ok(options.length > 50);
  assert.ok(options.some((option) => option.zone === 'UTC'));
  const kathmandu = options.find((option) => option.zone === KATHMANDU);
  assert.equal(kathmandu?.offset, 'UTC+05:45');
  assert.ok(kathmandu && matchesTimeZone(kathmandu, 'kathm'));
  assert.ok(kathmandu && matchesTimeZone(kathmandu, '+05:45'));
  // Offered by its current name where the engine lists an older one.
  assert.ok(options.some((option) => option.zone === KOLKATA));
  assert.ok(!options.some((option) => option.zone === 'Asia/Calcutta'));
  const pago = options.find((option) => option.zone === PAGO_PAGO);
  assert.ok(pago && matchesTimeZone(pago, 'pago pago'));
  assert.ok(pago && matchesTimeZone(pago, '-11'));
  assert.ok(pago && !matchesTimeZone(pago, 'kathmandu'));
});
