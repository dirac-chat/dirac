import dayjs, { Dayjs } from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

/**
 * The time zone every time the app shows is in: an IANA name such as
 * `Asia/Kolkata`, or `undefined` for the system's own zone (the default).
 * Chosen in Settings > General (`timeZone`), on this device only. Every
 * function here that turns a timestamp into a date or a time, or a date into
 * a timestamp, takes it, so that no caller can leave it out.
 */
export type TimeZone = string | undefined;

/** The zone's wall-clock fields for a timestamp, from one cached formatter. */
const formatters = new Map<string, Intl.DateTimeFormat>();
const formatterFor = (zone: string): Intl.DateTimeFormat => {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      era: 'short',
    });
    formatters.set(zone, formatter);
  }
  return formatter;
};

/**
 * Whether this engine knows the zone. A name it does not know (a zone removed
 * from its data, or a hand-edited setting) falls back to the system's zone.
 */
export const isKnownTimeZone = (zone: string): boolean => {
  try {
    formatterFor(zone);
    return true;
  } catch {
    return false;
  }
};

const MINUTE = 60_000;

/**
 * The zone's offset from UTC at a moment, in minutes (east positive), as the
 * zone's own rules give it, daylight saving included.
 */
export const zoneOffsetMinutes = (ts: number, zone: string): number => {
  const parts = formatterFor(zone).formatToParts(new Date(ts));
  const field = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  let year = field('year');
  // Years before the common era come as 1, 2, … with the era beside them.
  if (parts.find((part) => part.type === 'era')?.value.startsWith('B')) year = 1 - year;
  const wall = Date.UTC(
    year,
    field('month') - 1,
    field('day'),
    // Older engines say 24 for midnight even with `h23`.
    field('hour') % 24,
    field('minute'),
    field('second')
  );
  const second = ts - (((ts % 1000) + 1000) % 1000);
  return Math.round((wall - second) / MINUTE);
};

/** "UTC+05:30", "UTC−03:00", "UTC" for a zone at a moment. */
export const utcOffsetLabel = (ts: number, zone: string): string => {
  const minutes = zoneOffsetMinutes(ts, zone);
  if (minutes === 0) return 'UTC';
  const abs = Math.abs(minutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `UTC${minutes < 0 ? '−' : '+'}${hh}:${mm}`;
};

/**
 * A timestamp as a dayjs whose fields (`hour()`, `date()`, `format()`) are the
 * zone's wall clock: for reading and formatting those fields and for calendar
 * arithmetic on them, not for its `valueOf()`, which is shifted by the offset.
 * With no zone it is plain `dayjs(ts)`: the system's zone, exactly as before
 * the setting existed.
 *
 * Built in UTC from the zone's offset rather than with the utc plugin's
 * `utcOffset`, which shifts through the system's zone and is off by an hour
 * when the system's zone changes its clocks in between.
 */
export const inZone = (ts: number, zone: TimeZone): Dayjs => {
  if (!zone || !isKnownTimeZone(zone)) return dayjs(ts);
  return dayjs.utc(ts + zoneOffsetMinutes(ts, zone) * MINUTE);
};

const DAY = 86_400_000;

/**
 * The moment a wall-clock time in the zone means. A time the zone skips (the
 * hour lost when daylight saving starts) is read with the offset from before
 * the change, so it lands that far after it, as clocks do; a time the zone
 * has twice (the hour repeated when it ends) is its first occurrence.
 */
export const zonedWallTime = (
  zone: TimeZone,
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0
): number => {
  if (!zone || !isKnownTimeZone(zone)) {
    return new Date(year, month - 1, day, hour, minute).getTime();
  }
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const before = zoneOffsetMinutes(wall - DAY, zone);
  const after = zoneOffsetMinutes(wall + DAY, zone);
  const fits = [before, after]
    .map((offset) => wall - offset * MINUTE)
    .filter((ts) => wall - zoneOffsetMinutes(ts, zone) * MINUTE === ts);
  if (fits.length > 0) return Math.min(...fits);
  return wall - before * MINUTE;
};

/** The zone's calendar day of a timestamp, as `YYYY-MM-DD`. */
const dayKey = (ts: number, zone: TimeZone): string => inZone(ts, zone).format('YYYY-MM-DD');

export const today = (ts: number, zone: TimeZone): boolean =>
  dayKey(ts, zone) === dayKey(Date.now(), zone);

export const yesterday = (ts: number, zone: TimeZone): boolean =>
  dayKey(ts, zone) === inZone(Date.now(), zone).subtract(1, 'day').format('YYYY-MM-DD');

export const timeHour = (ts: number, hour24Clock: boolean, zone: TimeZone): string =>
  inZone(ts, zone).format(hour24Clock ? 'HH' : 'hh');
export const timeMinute = (ts: number, zone: TimeZone): string => inZone(ts, zone).format('mm');
export const timeAmPm = (ts: number, zone: TimeZone): string => inZone(ts, zone).format('A');
export const timeDay = (ts: number, zone: TimeZone): string => inZone(ts, zone).format('D');
export const timeMon = (ts: number, zone: TimeZone): string => inZone(ts, zone).format('MMM');
export const timeMonth = (ts: number, zone: TimeZone): string => inZone(ts, zone).format('MMMM');
export const timeYear = (ts: number, zone: TimeZone): string => inZone(ts, zone).format('YYYY');

export const timeHourMinute = (ts: number, hour24Clock: boolean, zone: TimeZone): string =>
  inZone(ts, zone).format(hour24Clock ? 'HH:mm' : 'hh:mm A');

export const timeDayMonYear = (ts: number, dateFormatString: string, zone: TimeZone): string =>
  inZone(ts, zone).format(dateFormatString);

/** A date and its time, in the formats chosen in Settings > General. */
export const timeDateAndTime = (
  ts: number,
  dateFormatString: string,
  hour24Clock: boolean,
  zone: TimeZone
): string =>
  `${timeDayMonYear(ts, dateFormatString, zone)} ${timeHourMinute(ts, hour24Clock, zone)}`;

/** A short date, "Mar 8", in the zone. */
export const timeShortDate = (ts: number, zone: TimeZone): string =>
  new Date(ts).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(zone && isKnownTimeZone(zone) ? { timeZone: zone } : {}),
  });

/**
 * A time of day in the locale's own form ("3:04:05 PM", "15:04:05"), in the
 * zone: for the times a retry is due.
 */
export const timeLocaleClock = (ts: number, zone: TimeZone): string =>
  new Date(ts).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    ...(zone && isKnownTimeZone(zone) ? { timeZone: zone } : {}),
  });

export const daysInMonth = (month: number, year: number): number =>
  dayjs(`${year}-${month}-1`).daysInMonth();

/** The start of a calendar day in the zone. */
export const dateFor = (year: number, month: number, day: number, zone: TimeZone): number =>
  zonedWallTime(zone, year, month, day);

/**
 * The day keys of timestamps already asked about, by zone and timestamp: a
 * timeline's rows compare the day of every message with the one before each
 * time they are built. The device's own zone is keyed by its offset at the
 * timestamp, so that a change of the system's zone asks again.
 */
const knownDayKeys = new Map<string, string>();
const KNOWN_DAY_KEYS_MAX = 20_000;

const knownDayKey = (ts: number, zone: TimeZone): string => {
  const key = `${zone ?? `local${new Date(ts).getTimezoneOffset()}`} ${ts}`;
  let day = knownDayKeys.get(key);
  if (day === undefined) {
    day = dayKey(ts, zone);
    if (knownDayKeys.size >= KNOWN_DAY_KEYS_MAX) knownDayKeys.clear();
    knownDayKeys.set(key, day);
  }
  return day;
};

export const inSameDay = (ts1: number, ts2: number, zone: TimeZone): boolean =>
  knownDayKey(ts1, zone) === knownDayKey(ts2, zone);

/**
 * A timestamp as a `datetime-local` input shows it (`YYYY-MM-DDTHH:mm`), the
 * wall clock of the zone.
 */
export const formatDateTimeLocal = (timestamp: number | undefined, zone: TimeZone): string => {
  if (typeof timestamp !== 'number') return '';
  return inZone(timestamp, zone).format('YYYY-MM-DDTHH:mm');
};

const DATE_TIME_LOCAL = /^(\d{4,})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/;

/**
 * What a date and time a person entered (`YYYY-MM-DDTHH:mm`, as a
 * `datetime-local` input gives it) means as a moment: the wall clock of the
 * zone. Nothing for anything else.
 */
export const parseDateTimeLocal = (value: string, zone: TimeZone): number | undefined => {
  const match = DATE_TIME_LOCAL.exec(value.trim());
  if (!match) return undefined;
  const [, y, mo, d, h, mi, s] = match;
  const ts =
    zonedWallTime(zone, Number(y), Number(mo), Number(d), Number(h ?? 0), Number(mi ?? 0)) +
    Number(s ?? 0) * 1000;
  return Number.isNaN(ts) ? undefined : ts;
};

export const minuteDifference = (ts1: number, ts2: number): number => {
  const dt1 = new Date(ts1);
  const dt2 = new Date(ts2);

  let diff = (dt2.getTime() - dt1.getTime()) / 1000;
  diff /= 60;
  return Math.abs(Math.round(diff));
};

export const hour24to12 = (hour24: number): number => {
  const h = hour24 % 12;

  if (h === 0) return 12;
  return h;
};

export const hour12to24 = (hour: number, pm: boolean): number => {
  if (hour === 12) {
    return pm ? 12 : 0;
  }
  return pm ? hour + 12 : hour;
};

export const secondsToMs = (seconds: number) => seconds * 1000;

export const minutesToMs = (minutes: number) => minutes * secondsToMs(60);

export const hoursToMs = (hour: number) => hour * minutesToMs(60);

export const daysToMs = (days: number) => days * hoursToMs(24);

/** The start of today in the zone. */
export const getToday = (zone: TimeZone) => {
  const date = inZone(Date.now(), zone);
  return dateFor(date.year(), date.month() + 1, date.date(), zone);
};

/** The start of yesterday in the zone. */
export const getYesterday = (zone: TimeZone) => {
  const date = inZone(Date.now(), zone).subtract(1, 'day');
  return dateFor(date.year(), date.month() + 1, date.date(), zone);
};

// Compact, coarse duration used by the mentions scanner depth readout, e.g.
// "4h 15m", "3d 2h", "45s". Shows at most the two largest non-zero units.
export const formatDurationShort = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  const sec = total % 60;
  const min = Math.floor(total / 60) % 60;
  const hr = Math.floor(total / 3600) % 24;
  const day = Math.floor(total / 86400);
  if (day > 0) return hr ? `${day}d ${hr}h` : `${day}d`;
  if (hr > 0) return min ? `${hr}h ${min}m` : `${hr}h`;
  if (min > 0) return sec ? `${min}m ${sec}s` : `${min}m`;
  return `${sec}s`;
};
