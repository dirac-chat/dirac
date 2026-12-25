import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Column, Range, dateColumns, startOf, timeColumns } from './pickMoment';

const ZONE = 'America/Los_Angeles';
const RANGE: Range = { min: Date.UTC(2029, 0, 1), max: Date.UTC(2032, 0, 1) };

const pick = (columns: Column[], name: string, label: string): number => {
  const column = columns.find((one) => one.name === name);
  const choice = column?.choices.find((one) => one.label === label);
  assert.ok(choice, `${name} ${label}`);
  return choice.moment();
};
const chosen = (columns: Column[]): string =>
  columns
    .map(({ choices }) => choices.filter((one) => one.chosen).map(({ label }) => label))
    .join(' ');

const from = (first: string, last: string): string[] =>
  Array.from({ length: Number(last) - Number(first) + 1 }, (_, index) =>
    String(Number(first) + index).padStart(2, '0')
  );

test('a day of another offset keeps the clock', () => {
  // 15:20 in winter, then in summer.
  const winter = Date.UTC(2031, 2, 5, 23, 20);
  const summer = pick(dateColumns(winter, RANGE, ZONE), 'Day', '20');
  assert.equal(summer, Date.UTC(2031, 2, 20, 22, 20));
  assert.equal(chosen(timeColumns(summer, RANGE, ZONE, true)), '15 20');
  assert.equal(chosen(timeColumns(summer, RANGE, ZONE, false)), '03 20 PM');
});

test('a minute of the hour that comes twice stays in the one chosen', () => {
  // The clocks go back from two to one on 2 November 2031 at 09:00 UTC.
  const second = Date.UTC(2031, 10, 2, 9, 30);
  assert.equal(chosen(timeColumns(second, RANGE, ZONE, true)), '01 30');
  assert.equal(
    pick(timeColumns(second, RANGE, ZONE, true), 'Minutes', '45'),
    Date.UTC(2031, 10, 2, 9, 45)
  );
});

test('a day that a month does not have becomes its last, in a leap year too', () => {
  const march = Date.UTC(2031, 2, 31, 12);
  assert.equal(pick(dateColumns(march, RANGE, 'UTC'), 'Month', 'Feb'), Date.UTC(2031, 1, 28, 12));
  const wide = { ...RANGE, min: Date.UTC(2020, 0, 1) };
  const leap = Date.UTC(2028, 1, 29, 12);
  assert.equal(pick(dateColumns(leap, wide, 'UTC'), 'Year', '2030'), Date.UTC(2030, 1, 28, 12));
});

test('what is picked never leaves the range, and what lies outside is closed', () => {
  const range = { min: Date.UTC(2031, 4, 14, 13, 10, 20), max: Date.UTC(2031, 4, 16, 9, 5) };
  const open = (columns: Column[], name: string) =>
    columns
      .find((one) => one.name === name)
      ?.choices.filter((one) => one.open)
      .map(({ label }) => label);
  const last = dateColumns(range.max, range, 'UTC');
  assert.deepEqual(open(last, 'Day'), ['14', '15', '16']);
  assert.deepEqual(open(last, 'Month'), ['May']);
  const first = pick(last, 'Day', '14');
  assert.equal(first, range.min, 'nine in the morning was before the room');
  const clock = timeColumns(first, range, 'UTC', false);
  assert.deepEqual(open(clock, 'Period'), ['PM']);
  assert.deepEqual(open(clock, 'Hour'), from('01', '11'));
  assert.deepEqual(open(timeColumns(range.max, range, 'UTC', false), 'Period'), ['AM']);
});

test('it looks from the start of the minute, and not before the room began', () => {
  const at = Date.UTC(2031, 4, 14, 13, 10, 20);
  assert.equal(startOf(at, RANGE), Date.UTC(2031, 4, 14, 13, 10));
  assert.equal(startOf(at, { ...RANGE, min: at }), at);
});
