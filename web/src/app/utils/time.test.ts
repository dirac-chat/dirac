import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dateFor,
  daysInMonth,
  daysToMs,
  formatDateTimeLocal,
  formatDurationShort,
  getToday,
  getYesterday,
  hour12to24,
  hour24to12,
  hoursToMs,
  inSameDay,
  inZone,
  isKnownTimeZone,
  minuteDifference,
  minutesToMs,
  parseDateTimeLocal,
  timeDateAndTime,
  timeDayMonYear,
  timeHourMinute,
  timeLocaleClock,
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

test('midnight and noon are 12 on a 12-hour clock', () => {
  assert.equal(timeHourMinute(utc('2026-03-04T00:07'), false, 'UTC'), '12:07 AM');
  assert.equal(timeHourMinute(utc('2026-03-04T12:07'), false, 'UTC'), '12:07 PM');
  assert.equal(timeHourMinute(utc('2026-03-04T00:07'), true, 'UTC'), '00:07');
  for (let hour = 0; hour < 24; hour += 1) {
    const shown = hour24to12(hour);
    assert.ok(shown >= 1 && shown <= 12, String(hour));
    assert.equal(hour12to24(shown, hour >= 12), hour);
  }
  assert.equal(hour24to12(0), 12);
  assert.equal(hour24to12(12), 12);
  assert.equal(hour24to12(13), 1);
});

test('only a zone the engine knows is known', () => {
  ['UTC', KATHMANDU, NEW_YORK].forEach((zone) => {
    assert.equal(isKnownTimeZone(zone), true, zone);
    assert.equal(isKnownTimeZone(zone), true, zone);
  });
  ['Not/AZone', '', 'Asia/Kathmandu2'].forEach((zone) => {
    assert.equal(isKnownTimeZone(zone), false, zone);
    assert.equal(isKnownTimeZone(zone), false, zone);
  });
  const ts = new Date(2026, 2, 4, 15, 7).getTime();
  assert.equal(parseDateTimeLocal('2026-03-04T15:07', 'Not/AZone'), ts);
  assert.equal(formatDateTimeLocal(ts, 'Not/AZone'), '2026-03-04T15:07');
  assert.equal(timeShortDate(ts, 'Not/AZone'), 'Mar 4');
});

test('the seconds and part seconds of a moment do not change its offset', () => {
  [0, 1, 999, 1000, 59_999].forEach((more) => {
    assert.equal(zoneOffsetMinutes(utc('2026-03-04T15:07') + more, KATHMANDU), 345);
    // Before 1970 as well.
    assert.equal(zoneOffsetMinutes(utc('1969-03-04T15:07') + more, 'UTC'), 0);
  });
});

test('the time a retry is due has its seconds, in the zone', () => {
  const clock = timeLocaleClock(utc('2026-03-04T15:07:05'), KATHMANDU);
  assert.equal(clock.replace(/\s/g, ' '), '8:52:05 PM');
  const local = new Date(2026, 2, 4, 9, 7, 5).getTime();
  [undefined, 'Not/AZone'].forEach((zone) =>
    assert.equal(timeLocaleClock(local, zone).replace(/\s/g, ' '), '9:07:05 AM')
  );
});

test('a month has its days, leap years included', () => {
  const months = Array.from({ length: 12 }, (_, i) => daysInMonth(i + 1, 2026));
  assert.deepEqual(months, [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]);
  assert.equal(daysInMonth(2, 2024), 29);
  assert.equal(daysInMonth(2, 2000), 29);
  assert.equal(daysInMonth(2, 2100), 28);
});

test('days, hours and minutes are counted in milliseconds', () => {
  assert.equal(minutesToMs(2), 120_000);
  assert.equal(hoursToMs(2), 7_200_000);
  assert.equal(daysToMs(2), 172_800_000);
  assert.equal(daysToMs(0), 0);
});

test('the minutes between two moments are rounded, whichever is first', () => {
  const ts = utc('2026-03-04T15:07');
  assert.equal(minuteDifference(ts, ts), 0);
  assert.equal(minuteDifference(ts, ts + 29_000), 0);
  assert.equal(minuteDifference(ts, ts + 31_000), 1);
  assert.equal(minuteDifference(ts, ts + 89_000), 1);
  assert.equal(minuteDifference(ts, ts + 91_000), 2);
  assert.equal(minuteDifference(ts + 600_000, ts), 10);
});

test('a duration is told in its two largest units', () => {
  const cases: [number, string][] = [
    [0, '0s'],
    [999, '0s'],
    [45_000, '45s'],
    [60_000, '1m'],
    [90_500, '1m 30s'],
    [3_600_000, '1h'],
    // The unit after the largest is left out where it is none.
    [3_605_000, '1h'],
    [15_300_000, '4h 15m'],
    [86_400_000, '1d'],
    [86_400_000 + 300_000, '1d'],
    [266_400_000, '3d 2h'],
    [-5_000, '0s'],
  ];
  cases.forEach(([ms, text]) => assert.equal(formatDurationShort(ms), text));
});

test('two moments of the device are on the same day by its own calendar', () => {
  const at = (day: number, hour: number, minute: number) =>
    new Date(2026, 2, day, hour, minute).getTime();
  assert.equal(inSameDay(at(4, 0, 0), at(4, 23, 59), undefined), true);
  assert.equal(inSameDay(at(4, 23, 59), at(5, 0, 0), undefined), false);
  // Asked again, and the other way round.
  assert.equal(inSameDay(at(5, 0, 0), at(4, 23, 59), undefined), false);
  assert.equal(inSameDay(at(4, 0, 0), at(4, 23, 59), undefined), true);
});

test('the same moment is on different days of different zones, asked in turn', () => {
  const nine = utc('2026-03-04T09:00');
  const eleven = utc('2026-03-04T11:00');
  for (let i = 0; i < 2; i += 1) {
    assert.equal(inSameDay(nine, eleven, 'UTC'), true);
    assert.equal(inSameDay(nine, eleven, KIRITIMATI), false);
  }
});

test('the days of a long timeline are told apart quickly, also when asked again', () => {
  const start = utc('2026-01-01T00:00');
  const began = performance.now();
  for (let round = 0; round < 10; round += 1) {
    for (let i = 1; i < 5000; i += 1) {
      const changed = !inSameDay(start + (i - 1) * 600_000, start + i * 600_000, KATHMANDU);
      // Midnight in Kathmandu is 18:15 UTC, which is between two of these.
      if (round === 0) assert.equal(changed, i % 144 === 110, String(i));
    }
  }
  assert.ok(performance.now() - began < 1500);
});

test('a date and time as a person enters it may have seconds or no time', () => {
  assert.equal(parseDateTimeLocal('2026-03-05', KATHMANDU), utc('2026-03-04T18:15'));
  assert.equal(parseDateTimeLocal('2026-03-05T00:00:30', KATHMANDU), utc('2026-03-04T18:15:30'));
  assert.equal(parseDateTimeLocal('2026-03-05T00:00:30.5', KATHMANDU), utc('2026-03-04T18:15:30'));
  assert.equal(parseDateTimeLocal(' 2026-03-05T00:00 ', KATHMANDU), utc('2026-03-04T18:15'));
  ['2026-3-5', '05/03/2026', '2026-03-05 00:00', '2026-03-05T0:00', '2026-03-05T00:00Z'].forEach(
    (value) => assert.equal(parseDateTimeLocal(value, KATHMANDU), undefined, value)
  );
  // The first moment of 1970 is a moment, not nothing.
  assert.equal(formatDateTimeLocal(0, 'UTC'), '1970-01-01T00:00');
  assert.equal(parseDateTimeLocal('1970-01-01T00:00', 'UTC'), 0);
});

test('a day or a time that does not exist is not taken for another', () => {
  [
    '2026-02-31',
    '2026-02-29T10:00',
    '2026-04-31',
    '2026-13-01',
    '2026-00-10',
    '2026-01-00',
    '2026-01-01T24:00',
    '2026-01-01T10:60',
    '2026-01-01T10:00:60',
  ].forEach((value) =>
    [undefined, KATHMANDU].forEach((zone) =>
      assert.equal(parseDateTimeLocal(value, zone), undefined, value)
    )
  );
  assert.equal(parseDateTimeLocal('2024-02-29', 'UTC'), utc('2024-02-29T00:00'));
});

test('a year before 100 is that year, not one of the last century', () => {
  ['0000-02-29T00:00', '0001-01-01T12:30', '0050-06-01T00:00', '0099-12-31T23:59'].forEach(
    (value) => {
      const ts = parseDateTimeLocal(value, 'UTC');
      assert.equal(ts, utc(value), value);
      assert.equal(formatDateTimeLocal(ts, 'UTC'), value);
      const local = new Date(parseDateTimeLocal(value, undefined) ?? 0);
      assert.equal(local.getFullYear(), Number(value.slice(0, 4)));
    }
  );
});

test('half a minute is rounded the same whichever moment is first', () => {
  const ts = utc('2026-03-04T15:07');
  [30_000, 90_000, 150_000].forEach((more, i) => {
    assert.equal(minuteDifference(ts, ts + more), i + 1);
    assert.equal(minuteDifference(ts + more, ts), i + 1);
  });
});

test('a clock that changed a minute after midnight is read to the minute', () => {
  // St. John's went back at 00:01 on 1 November 2009, which is 02:31 UTC.
  const ST_JOHNS = 'America/St_Johns';
  assert.equal(zoneOffsetMinutes(utc('2009-11-01T02:30:59'), ST_JOHNS), -150);
  assert.equal(zoneOffsetMinutes(utc('2009-11-01T02:31'), ST_JOHNS), -210);
  assert.equal(inSameDay(utc('2009-11-01T02:30'), utc('2009-11-01T02:31'), ST_JOHNS), false);
});

test('a day that the clocks begin at one o’clock begins then', () => {
  // Cairo went from midnight to 01:00 on 24 April 2026.
  assert.equal(dateFor(2026, 4, 24, 'Africa/Cairo'), utc('2026-04-23T22:00'));
  assert.equal(timeHourMinute(dateFor(2026, 4, 24, 'Africa/Cairo'), true, 'Africa/Cairo'), '01:00');
});

test('times that no calendar has need no date line between them, but one around them', () => {
  const now = utc('2026-03-04T15:07');
  [undefined, 'Not/AZone', 'UTC', KATHMANDU].forEach((zone) => {
    assert.equal(inSameDay(1e300, 2e300, zone), true, zone);
    assert.equal(inSameDay(8.65e15, 9e15, zone), true, zone);
    assert.equal(inSameDay(NaN, 1e300, zone), true, zone);
    assert.equal(inSameDay(now, 1e300, zone), false, zone);
    assert.equal(inSameDay(1e300, now, zone), false, zone);
  });
});

test('a time beyond what a clock can show stops nothing', () => {
  // Another homeserver can date an event as it likes.
  [NaN, 1e300, -1e300, 8.64e15, -8.64e15].forEach((ts) =>
    [undefined, 'UTC', KATHMANDU].forEach((zone) => {
      assert.equal(typeof timeDateAndTime(ts, 'D MMM YYYY', true, zone), 'string');
      assert.equal(typeof timeShortDate(ts, zone), 'string');
      assert.equal(typeof timeLocaleClock(ts, zone), 'string');
      assert.equal(inSameDay(ts, 0, zone), false);
      assert.equal(today(ts, zone), false);
    })
  );
});
