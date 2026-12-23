import dayjs, { Dayjs } from 'dayjs';
import utcPlugin from 'dayjs/plugin/utc';

dayjs.extend(utcPlugin);

/**
 * The IANA name of a zone; undefined for the system's own. An empty name, or
 * one the browser does not know, also means the system's.
 */
export type TimeZone = string | undefined;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const minutesToMs = (minutes: number): number => minutes * MINUTE;
export const hoursToMs = (hour: number): number => hour * HOUR;
export const daysToMs = (days: number): number => days * DAY;

/** A wall clock: a year, a month from 1, a day, and a time. */
type Wall = [year: number, month: number, day: number, hour: number, minute: number];

/** A wall clock counted as if it were UTC's. */
const wallToMs = ([year, month, day, hour, minute]: Wall): number =>
  // Unlike `Date.UTC`, this takes the years before 100 for themselves.
  new Date(0).setUTCFullYear(year, month - 1, day) + hour * HOUR + minute * MINUTE;

/** Reads the clocks of a zone, and remembers its offset on the days asked about. */
type ZoneClock = {
  format: Intl.DateTimeFormat;
  /** By day of UTC; undefined on the days it changes. */
  offsets: Map<number, number | undefined>;
};

const numeric = 'numeric' as const;
const CLOCK_DATE = { era: 'short', year: numeric, month: numeric, day: numeric } as const;
const CLOCK_TIME = { hour: numeric, minute: numeric, hourCycle: 'h23' } as const;

/** Sets up a clock; the browser throws for a zone it does not know. */
const makeClock = (timeZone: string): ZoneClock | null => {
  try {
    const options = { ...CLOCK_DATE, ...CLOCK_TIME, timeZone };
    return { format: new Intl.DateTimeFormat('en-US', options), offsets: new Map() };
  } catch {
    return null;
  }
};

const clocks = new Map<string, ZoneClock | null>();

/** The clock of a zone, set up once; null for a zone there is none of. */
const clockOf = (zone: string): ZoneClock | null => {
  const kept = clocks.get(zone);
  if (kept !== undefined) return kept;
  const made = makeClock(zone);
  clocks.set(zone, made);
  return made;
};

export const isKnownTimeZone = (zone: string): boolean => clockOf(zone) !== null;

const known = (zone: TimeZone): string | undefined =>
  zone && isKnownTimeZone(zone) ? zone : undefined;

/** A zone's distance from UTC at a moment, as its clock shows it. */
const readOffset = ({ format }: ZoneClock, ts: number): number => {
  const parts = new Map(format.formatToParts(ts).map(({ type, value }) => [type, value]));
  const number = (type: Intl.DateTimeFormatPartTypes) => Number(parts.get(type));
  const year = parts.get('era') === 'BC' ? 1 - number('year') : number('year');
  const wall = wallToMs([year, number('month'), number('day'), number('hour'), number('minute')]);
  return Math.round((wall - Math.floor(ts / MINUTE) * MINUTE) / MINUTE);
};

/** Whether no calendar has this time: the events of others carry any number at all. */
const isBeyondDates = (ts: number): boolean => Number.isNaN(new Date(ts).getTime());

/** How far a zone is ahead of UTC at a moment, in minutes. */
export const zoneOffsetMinutes = (ts: number, zone: string): number => {
  const clock = clockOf(zone);
  if (!clock || isBeyondDates(ts)) return 0;
  const day = Math.floor(ts / DAY);
  if (!clock.offsets.has(day)) {
    // Reading a clock is slow, and a timeline asks for every message: a day
    // that begins and ends with the same offset has it all along.
    const [first, last] = [day, day + 1].map((of) => {
      const edge = Math.min(Math.max(of * DAY, -8.64e15), 8.64e15);
      return readOffset(clock, edge);
    });
    clock.offsets.set(day, first === last ? first : undefined);
  }
  return clock.offsets.get(day) ?? readOffset(clock, ts);
};

/** A zone's offset as text: "UTC", "UTC+05:30", "UTC−03:00". */
export const utcOffsetLabel = (ts: number, zone: string): string => {
  const offset = zoneOffsetMinutes(ts, zone);
  if (offset === 0) return 'UTC';
  const pad = (count: number) => String(count).padStart(2, '0');
  const minutes = Math.abs(offset);
  return `UTC${offset < 0 ? '\u2212' : '+'}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
};

/**
 * A moment as the clock of the zone shows it, to read, format, and count
 * days with. With a zone set it is that clock written as UTC, so its own
 * timestamp is not the moment.
 */
export const inZone = (ts: number, zone: TimeZone): Dayjs => {
  const name = known(zone);
  return name ? dayjs.utc(ts + minutesToMs(zoneOffsetMinutes(ts, name))) : dayjs(ts);
};

/**
 * The moment the clock of the zone shows a time, with months from 1. A time
 * the clocks skip lands as much after the change, and one they show twice is
 * the first.
 */
export const zonedWallTime = (
  zone: TimeZone,
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0
): number => {
  const name = known(zone);
  if (!name) {
    const date = new Date(2000, 0, 1);
    date.setFullYear(year, month - 1, day);
    return date.setHours(hour, minute);
  }
  const wall = wallToMs([year, month, day, hour, minute]);
  // The clock had one of these offsets then: they differ around a change.
  const before = zoneOffsetMinutes(wall - DAY, name);
  const after = zoneOffsetMinutes(wall + DAY, name);
  const early = wall - minutesToMs(before);
  const late = wall - minutesToMs(after);
  const isLate =
    zoneOffsetMinutes(early, name) !== before && zoneOffsetMinutes(late, name) === after;
  return isLate ? late : early;
};

/** The start of a day in the zone, with months from 1. */
export const dateFor = (year: number, month: number, day: number, zone: TimeZone): number =>
  zonedWallTime(zone, year, month, day);

const startOfDay = (day: Dayjs, zone: TimeZone): number =>
  dateFor(day.year(), day.month() + 1, day.date(), zone);

/** When today started in the zone. */
export const getToday = (zone: TimeZone): number => startOfDay(inZone(Date.now(), zone), zone);

/** When yesterday started in the zone. */
export const getYesterday = (zone: TimeZone): number =>
  startOfDay(inZone(Date.now(), zone).subtract(1, 'day'), zone);

/**
 * Whether two moments are on one day of the zone's calendar. All that no
 * calendar has are on one: messages with such times need no date line between
 * them.
 */
export const inSameDay = (ts1: number, ts2: number, zone: TimeZone): boolean => {
  if (isBeyondDates(ts1) || isBeyondDates(ts2)) return isBeyondDates(ts1) && isBeyondDates(ts2);
  const name = known(zone);
  if (!name) {
    // Asked anew each time: the system's zone can change while the app runs.
    const [a, b] = [new Date(ts1), new Date(ts2)];
    return (
      a.getDate() === b.getDate() &&
      a.getMonth() === b.getMonth() &&
      a.getFullYear() === b.getFullYear()
    );
  }
  const [a, b] = [ts1, ts2].map((ts) =>
    Math.floor((ts + minutesToMs(zoneOffsetMinutes(ts, name))) / DAY)
  );
  return a === b;
};

export const today = (ts: number, zone: TimeZone): boolean => inSameDay(ts, Date.now(), zone);

export const yesterday = (ts: number, zone: TimeZone): boolean =>
  inSameDay(ts, getYesterday(zone), zone);

/** The minutes between two moments, whichever is first. */
export const minuteDifference = (ts1: number, ts2: number): number =>
  Math.round(Math.abs(ts1 - ts2) / MINUTE);

/** The days of a month, counted from 1. */
export const daysInMonth = (month: number, year: number): number =>
  new Date(wallToMs([year, month + 1, 0, 0, 0])).getUTCDate();

/** A moment written once in each of the dayjs formats, with a space between. */
const written = (ts: number, zone: TimeZone, ...formats: string[]): string => {
  const moment = inZone(ts, zone);
  return formats.map((format) => moment.format(format)).join(' ');
};

/** "15:04", or "03:04 PM". */
const clockFormat = (hour24Clock: boolean) => (hour24Clock ? 'HH:mm' : 'hh:mm A');

export const timeHourMinute = (ts: number, hour24Clock: boolean, zone: TimeZone): string =>
  written(ts, zone, clockFormat(hour24Clock));

/** The date in the format chosen in the settings. */
export const timeDayMonYear = (ts: number, dateFormatString: string, zone: TimeZone): string =>
  written(ts, zone, dateFormatString);

export const timeDateAndTime = (
  ts: number,
  dateFormatString: string,
  hour24Clock: boolean,
  zone: TimeZone
): string => written(ts, zone, dateFormatString, clockFormat(hour24Clock));

/** Those parts of a moment, as the browser's language writes them. */
const inOwnLanguage = (ts: number, zone: TimeZone, parts: Intl.DateTimeFormatOptions): string =>
  new Date(ts).toLocaleString(undefined, { ...parts, timeZone: known(zone) });

/** "Mar 8". */
export const timeShortDate = (ts: number, zone: TimeZone): string =>
  inOwnLanguage(ts, zone, { month: 'short', day: numeric });

/** "3:04:05 PM". */
export const timeLocaleClock = (ts: number, zone: TimeZone): string =>
  inOwnLanguage(ts, zone, { hour: numeric, minute: numeric, second: numeric });

/** A duration in its two largest units: "45s", "3m 20s", "4h", "3d 2h". */
export const formatDurationShort = (ms: number): string => {
  const units: [string, number][] = [
    ['d', DAY],
    ['h', HOUR],
    ['m', MINUTE],
    ['s', SECOND],
  ];
  const largest = units.findIndex(([, length]) => ms >= length);
  if (largest === -1) return '0s';
  const [name, length] = units[largest];
  const first = `${Math.floor(ms / length)}${name}`;
  const smaller = units[largest + 1];
  const rest = smaller ? Math.floor((ms % length) / smaller[1]) : 0;
  return rest > 0 ? `${first} ${rest}${smaller[0]}` : first;
};

/** A moment as an `<input type="datetime-local">` writes it. */
export const formatDateTimeLocal = (timestamp: number | undefined, zone: TimeZone): string =>
  timestamp === undefined ? '' : inZone(timestamp, zone).format('YYYY-MM-DDTHH:mm');

const DATE_TIME_LOCAL =
  /^(\d{4})-(\d\d)-(\d\d)(?:T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.\d+)?)?)?$/;

/**
 * The moment a date and time mean on the zone's clock, midnight where the
 * time is missing. Undefined for any other text, and for a day the calendar
 * does not have.
 */
export const parseDateTimeLocal = (value: string, zone: TimeZone): number | undefined => {
  const match = DATE_TIME_LOCAL.exec(value.trim());
  if (!match) return undefined;
  const [year, month, day, hour, minute, second] = match
    .slice(1)
    .map((digits: string | undefined) => Number(digits ?? 0));
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(month, year)) return undefined;
  return zonedWallTime(zone, year, month, day, hour, minute) + second * SECOND;
};

/** The hour of a 12-hour clock: midnight and noon are 12. */
export const hour24to12 = (hour24: number): number => hour24 % 12 || 12;

export const hour12to24 = (hour: number, pm: boolean): number => (hour % 12) + (pm ? 12 : 0);
