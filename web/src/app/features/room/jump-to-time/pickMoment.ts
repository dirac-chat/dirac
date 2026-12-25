import {
  TimeZone,
  daysInMonth,
  hour12to24,
  hour24to12,
  inZone,
  minutesToMs,
  zonedWallTime,
} from '../../../utils/time';

/** From the room's beginning to now: nothing else can be picked. */
export type Range = { min: number; max: number };

export const within = (ts: number, { min, max }: Range): number => Math.min(Math.max(ts, min), max);

/** What a calendar and a clock show, from the largest part down; months count from 1. */
type Wall = [year: number, month: number, day: number, hour: number, minute: number];

const wallAt = (ts: number, zone: TimeZone): Wall => {
  const at = inZone(ts, zone);
  return [at.year(), at.month() + 1, at.date(), at.hour(), at.minute()];
};

/** Which of two walls is earlier, by as many parts as the first has. */
const compare = (some: readonly number[], wall: Wall): number => {
  const at = some.findIndex((part, index) => part !== wall[index]);
  return at === -1 ? 0 : some[at] - wall[at];
};

export type Choice = {
  /** What there is to read. */
  label: string;
  chosen: boolean;
  /** Whether any of it lies in the range. */
  open: boolean;
  /** The moment it leads to: all but this part of the last one stays, as far as the range goes. */
  moment: () => number;
};
export type Column = { name: string; choices: Choice[] };

const from = (first: number, last: number): number[] =>
  Array.from({ length: last - first + 1 }, (_, index) => first + index);
const twoDigits = (count: number): string => String(count).padStart(2, '0');

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/** What is chosen now, and how far one can go from there. */
const around = (value: number, range: Range, zone: TimeZone) => {
  const [first, last] = [wallAt(range.min, zone), wallAt(range.max, zone)];
  return {
    now: wallAt(value, zone),
    first,
    last,
    reaches: (...parts: number[]) => compare(parts, first) >= 0 && compare(parts, last) <= 0,
    momentOf: ([year, month, day, hour, minute]: Wall) => {
      // A month without this day ends on its last.
      const there = Math.min(day, daysInMonth(month, year));
      return within(zonedWallTime(zone, year, month, there, hour, minute), range);
    },
  };
};

export const dateColumns = (value: number, range: Range, zone: TimeZone): Column[] => {
  const { now, first, last, reaches, momentOf } = around(value, range, zone);
  const [year, month, day, hour, minute] = now;
  return [
    {
      name: 'Day',
      choices: from(1, daysInMonth(month, year)).map((one) => ({
        label: String(one),
        chosen: one === day,
        open: reaches(year, month, one),
        moment: () => momentOf([year, month, one, hour, minute]),
      })),
    },
    {
      name: 'Month',
      choices: MONTHS.map((label, index) => ({
        label,
        chosen: index + 1 === month,
        open: reaches(year, index + 1),
        moment: () => momentOf([year, index + 1, day, hour, minute]),
      })),
    },
    {
      name: 'Year',
      choices: from(first[0], last[0]).map((one) => ({
        label: String(one),
        chosen: one === year,
        open: true,
        moment: () => momentOf([one, month, day, hour, minute]),
      })),
    },
  ];
};

export const timeColumns = (
  value: number,
  range: Range,
  zone: TimeZone,
  hour24Clock: boolean
): Column[] => {
  const { now, reaches, momentOf } = around(value, range, zone);
  const [year, month, day, hour, minute] = now;
  const afternoon = hour >= 12;
  const atHour = (one: number) => () => momentOf([year, month, day, one, minute]);

  const hours = hour24Clock ? from(0, 23) : from(0, 11).map((one) => one + (afternoon ? 12 : 0));
  const columns: Column[] = [
    {
      name: 'Hour',
      choices: hours.map((one) => ({
        label: twoDigits(hour24Clock ? one : hour24to12(one)),
        chosen: one === hour,
        open: reaches(year, month, day, one),
        moment: atHour(one),
      })),
    },
    {
      name: 'Minutes',
      choices: from(0, 59).map((one) => ({
        label: twoDigits(one),
        chosen: one === minute,
        open: reaches(year, month, day, hour, one),
        // In the hour that a clock shows twice, this stays in the one chosen.
        moment: () => within(value + minutesToMs(one - minute), range),
      })),
    },
  ];
  if (hour24Clock) return columns;
  const period = (label: string, pm: boolean): Choice => ({
    label,
    chosen: pm === afternoon,
    open: from(0, 11).some((one) => reaches(year, month, day, hour12to24(one, pm))),
    moment: atHour(hour12to24(hour24to12(hour), pm)),
  });
  return [...columns, { name: 'Period', choices: [period('AM', false), period('PM', true)] }];
};

/** From when on messages are looked for: the start of the minute, but never before the room's. */
export const startOf = (value: number, range: Range): number =>
  Math.max(value - (value % minutesToMs(1)), range.min);
