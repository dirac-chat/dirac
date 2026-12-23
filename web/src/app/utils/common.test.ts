import assert from 'node:assert/strict';
import test from 'node:test';
import type { IconName, IconSrc } from 'folds';
import {
  bytesToSize,
  getFileTypeIcon,
  millisecondsToMinutes,
  millisecondsToMinutesAndSeconds,
  nameInitials,
  parseGeoUri,
  randomNumberBetween,
  randomStr,
  replaceSpaceWithDash,
  scaleYDimension,
  secondsToMinutesAndSeconds,
  splitWithSpace,
  suffixRename,
  trimLeadingSlash,
  trimTrailingSlash,
} from './common';

test('a size is shown in decimal units with one digit after the point', () => {
  assert.equal(bytesToSize(0), '0KB');
  // Less than a kilobyte is a part of one.
  assert.equal(bytesToSize(1), '0.0 KB');
  assert.equal(bytesToSize(512), '0.5 KB');
  assert.equal(bytesToSize(1000), '1.0 KB');
  assert.equal(bytesToSize(1540), '1.5 KB');
  assert.equal(bytesToSize(1_000_000), '1.0 MB');
  assert.equal(bytesToSize(52_428_800), '52.4 MB');
  assert.equal(bytesToSize(1_500_000_000), '1.5 GB');
  assert.equal(bytesToSize(2_000_000_000_000), '2.0 TB');
});

test('a length is shown as minutes and seconds', () => {
  assert.equal(millisecondsToMinutesAndSeconds(0), '0:00');
  assert.equal(millisecondsToMinutesAndSeconds(9_999), '0:09');
  assert.equal(millisecondsToMinutesAndSeconds(59_999), '0:59');
  assert.equal(millisecondsToMinutesAndSeconds(60_000), '1:00');
  assert.equal(millisecondsToMinutesAndSeconds(754_000), '12:34');
  // Hours are counted as minutes.
  assert.equal(millisecondsToMinutesAndSeconds(3_661_000), '61:01');

  assert.equal(secondsToMinutesAndSeconds(0), '0:00');
  assert.equal(secondsToMinutesAndSeconds(5), '0:05');
  assert.equal(secondsToMinutesAndSeconds(65.4), '1:05');
  assert.equal(secondsToMinutesAndSeconds(754), '12:34');
  assert.equal(secondsToMinutesAndSeconds(3661), '61:01');
});

test('whole minutes are counted, and nothing is rounded up to one', () => {
  assert.equal(millisecondsToMinutes(0), '0');
  assert.equal(millisecondsToMinutes(59_999), '0');
  assert.equal(millisecondsToMinutes(60_000), '1');
  assert.equal(millisecondsToMinutes(3_600_000), '60');
});

test("a file's icon follows the first part of its type, in any case", () => {
  // Each icon stands for its own name here.
  const icons = new Proxy({} as Record<IconName, IconSrc>, {
    get: (_, name) => name as unknown as IconSrc,
  });
  const cases: [string, IconName][] = [
    ['audio/ogg', 'Play'],
    ['video/mp4', 'Vlc'],
    ['image/png', 'Photo'],
    ['IMAGE/PNG', 'Photo'],
    ['application/pdf', 'File'],
    ['text/plain', 'File'],
    ['', 'File'],
  ];
  cases.forEach(([type, icon]) =>
    assert.equal(getFileTypeIcon(icons, type) as unknown, icon, type)
  );
});

test('a random whole number lies between its two ends, both of them included', () => {
  const seen = new Set<number>();
  for (let i = 0; i < 2000; i += 1) seen.add(randomNumberBetween(3, 6));
  assert.deepEqual(Array.from(seen).sort(), [3, 4, 5, 6]);
  assert.equal(randomNumberBetween(7, 7), 7);
});

test('a height is scaled as the width beside it was', () => {
  assert.equal(scaleYDimension(600, 300, 400), 200);
  assert.equal(scaleYDimension(100, 300, 50), 150);
  // It is not rounded.
  assert.equal(scaleYDimension(1920, 300, 1080), 168.75);
});

test('the place in a geo address is read as it is written', () => {
  const place = { latitude: '51.5008', longitude: '-0.1247' };
  assert.deepEqual(parseGeoUri('geo:51.5008,-0.1247'), place);
  assert.deepEqual(parseGeoUri('geo:51.5008,-0.1247;u=35'), place);
  // A height is left out.
  assert.deepEqual(parseGeoUri('geo:51.5008,-0.1247,12;u=35'), place);
});

test('an address that names no place is none, and never throws', () => {
  ['', 'geo', 'geo:', 'geo:51.5008', 'geo:;u=35', '51.5008,-0.1247'].forEach((location) =>
    assert.equal(parseGeoUri(location), undefined, location)
  );
  assert.equal(parseGeoUri(undefined as unknown as string), undefined);
});

test('slashes are taken off one end only', () => {
  assert.equal(trimLeadingSlash('//a/b//'), 'a/b//');
  assert.equal(trimTrailingSlash('//a/b//'), '//a/b');
  assert.equal(trimLeadingSlash('a/b'), 'a/b');
  assert.equal(trimTrailingSlash('https://example.org'), 'https://example.org');
  assert.equal(trimLeadingSlash('///'), '');
  assert.equal(trimTrailingSlash('/'), '');
  assert.equal(trimLeadingSlash(''), '');
  // The same again: nothing is remembered from one call to the next.
  assert.equal(trimLeadingSlash('/a'), 'a');
  assert.equal(trimLeadingSlash('/a'), 'a');
  assert.equal(trimTrailingSlash('a/'), 'a');
  assert.equal(trimTrailingSlash('a/'), 'a');
});

test('the first letters of a name stand in for its picture', () => {
  assert.equal(nameInitials('Alice'), 'A');
  assert.equal(nameInitials('alice'), 'a');
  assert.equal(nameInitials('Alice Example', 2), 'Al');
  assert.equal(nameInitials('A', 2), 'A');
  // An emoji or a letter outside the basic plane is one letter, not half of one.
  assert.equal(nameInitials('\u{1F600} party'), '\u{1F600}');
  assert.equal(nameInitials('\u{1F600}\u{1F680}!', 2), '\u{1F600}\u{1F680}');
});

test('a name that is missing or empty has the replacement character', () => {
  [undefined, null, ''].forEach((name) => assert.equal(nameInitials(name), '\uFFFD'));
  assert.equal(nameInitials('', 2), '\uFFFD');
});

test('a random name is of capital letters, as many as asked for', () => {
  assert.match(randomStr(), /^[A-Z]{12}$/);
  assert.match(randomStr(4), /^[A-Z]{4}$/);
  assert.equal(randomStr(0), '');
  assert.notEqual(randomStr(), randomStr());
  // Every letter comes up.
  assert.equal(new Set(randomStr(5000)).size, 26);
});

test('a name that is taken gets the first number that is free', () => {
  const taken = new Set(['cat', 'cat1', 'cat2', 'cat4']);
  assert.equal(
    suffixRename('cat', (name) => taken.has(name)),
    'cat3'
  );
  // It always gets one: the name alone is not asked about.
  const asked: string[] = [];
  assert.equal(
    suffixRename('dog', (name) => {
      asked.push(name);
      return false;
    }),
    'dog1'
  );
  assert.deepEqual(asked, ['dog1']);
});

test('each space becomes a dash', () => {
  assert.equal(replaceSpaceWithDash('my big  room'), 'my-big--room');
  assert.equal(replaceSpaceWithDash(' a '), '-a-');
  assert.equal(replaceSpaceWithDash('a\tb-c'), 'a\tb-c');
  assert.equal(replaceSpaceWithDash(''), '');
});

test('the words after a command are split at each space', () => {
  assert.deepEqual(splitWithSpace('  @ann:example.org @bo:example.org '), [
    '@ann:example.org',
    '@bo:example.org',
  ]);
  assert.deepEqual(splitWithSpace('one'), ['one']);
  assert.deepEqual(splitWithSpace(''), []);
  assert.deepEqual(splitWithSpace(' \n '), []);
});
