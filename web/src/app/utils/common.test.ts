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
  shownHeight,
  secondsToMinutesAndSeconds,
  splitWithSpace,
  trimLeadingSlash,
  trimTrailingSlash,
  waitInWords,
  withoutEnd,
} from './common';
import { getTwitterProfileHandle } from '../components/url-preview/twitterUrl';
import { linkHosts } from '../features/message-search/filterValues';
import { otherAddress } from './linkWords';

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

test('a picture has a height whatever its message says of its size', () => {
  assert.equal(shownHeight({ w: 800, h: 600 }, 300), 225);
  assert.equal(shownHeight({ w: '800', h: '600' }, 300), 225);
  assert.equal(shownHeight({ w: 3000, h: 100 }, 300), 48);
  const senseless = [undefined, null, 0, -5, NaN, Infinity, 'wide', {}, [], true];
  senseless.forEach((side) => {
    assert.equal(shownHeight({ w: side, h: side }, 300), 300, String(side));
  });
  assert.equal(shownHeight(undefined, 152), 152);
  assert.equal(shownHeight({ w: 1, h: 1e300 }, 300), 10_000);
  assert.equal(shownHeight({ w: 1e-300, h: 1e300 }, 300), 10_000);
  assert.equal(shownHeight({ w: 600, h: 'high' }, 300), 150);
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

test('what a text ends with is taken off its end only', () => {
  assert.equal(withoutEnd('?! See you there?!..', '.!?'), '?! See you there');
  assert.equal(withoutEnd('...', '.'), '');
  assert.equal(withoutEnd('', '.'), '');
  assert.equal(withoutEnd('a-b]', '-]'), 'a-b');
});

test('the ends of long texts are found in little time', () => {
  const row = (char: string) => `${char.repeat(100_000)}a`;
  const from = performance.now();
  linkHosts(`https://example.org/${row('.')}`);
  otherAddress(`https://example.org/${row('.')}`, 'https://example.org/');
  getTwitterProfileHandle(`https://x.com/a${row('/')}`);
  assert.ok(performance.now() - from < 500, `${performance.now() - from} ms`);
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

test('a size that rounds up to the next unit is written in it', () => {
  assert.equal(bytesToSize(999_949), '999.9 KB');
  assert.equal(bytesToSize(999_999), '1.0 MB');
  assert.equal(bytesToSize(999_999_999), '1.0 GB');
  // There is no unit after the last.
  assert.equal(bytesToSize(5_000_000_000_000_000), '5000.0 TB');
});

test('a size that makes no sense is none', () => {
  [-1, -1_000_000, NaN, Infinity, undefined as unknown as number].forEach((size) =>
    assert.equal(bytesToSize(size), '0KB', String(size))
  );
});

test('seconds are rounded before they are parted from the minutes', () => {
  assert.equal(secondsToMinutesAndSeconds(59.4), '0:59');
  assert.equal(secondsToMinutesAndSeconds(59.5), '1:00');
  assert.equal(secondsToMinutesAndSeconds(119.9), '2:00');
});

test('a length that is not known is said to be so', () => {
  [NaN, Infinity, -5].forEach((length) => {
    assert.equal(secondsToMinutesAndSeconds(length), '-:--', String(length));
    assert.equal(millisecondsToMinutesAndSeconds(length * 1000), '-:--', String(length));
  });
});

test('a wait is told in seconds or minutes, and never as none', () => {
  const cases: [number | undefined, string][] = [
    [undefined, 'a moment'],
    [0, 'a moment'],
    [999, 'a moment'],
    [NaN, 'a moment'],
    [1000, '1 second'],
    [1001, '2 seconds'],
    [20_000, '20 seconds'],
    [59_000, '59 seconds'],
    [60_000, '1 minute'],
    // To the nearest minute.
    [89_000, '1 minute'],
    [90_000, '2 minutes'],
    [119_000, '2 minutes'],
    [180_000, '3 minutes'],
  ];
  cases.forEach(([ms, words]) => assert.equal(waitInWords(ms), words, String(ms)));
});

test('a place without a latitude or a longitude is none', () => {
  ['geo:,', 'geo:,;u=35', 'geo:51.5008,', 'geo:,-0.1247', 'geo: , '].forEach((location) =>
    assert.equal(parseGeoUri(location), undefined, location)
  );
});

test('a flag, a family or an accent is one letter of a name', () => {
  const flag = '\u{1F1EB}\u{1F1F7}';
  const family = '\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
  assert.equal(nameInitials(`${flag} Paris`), flag);
  assert.equal(nameInitials(`${family}${flag} home`, 2), `${family}${flag}`);
  assert.equal(nameInitials('E\u0301mile'), 'E\u0301');
  // The longest there is: two people of a skin tone each, and a kiss.
  const kiss = '\u{1F469}\u{1F3FB}\u200D\u2764\uFE0F\u200D\u{1F48B}\u200D\u{1F469}\u{1F3FF}';
  assert.equal(nameInitials(`${kiss}${kiss}${kiss}`, 2), `${kiss}${kiss}`);
});

test('blanks before a name are not its first letter', () => {
  assert.equal(nameInitials('  Alice'), 'A');
  assert.equal(nameInitials('\n\u00A0bo', 2), 'bo');
  assert.equal(nameInitials('   '), '\uFFFD');
});

test('long texts of strangers are read at once', () => {
  const size = 64 * 1024;
  const slashes = '/'.repeat(size);
  const start = performance.now();
  assert.equal(trimTrailingSlash(`${slashes}a`).length, size + 1);
  assert.equal(trimLeadingSlash(`a${slashes}`).length, size + 1);
  assert.equal(parseGeoUri(`geo:${','.repeat(size)}`), undefined);
  assert.equal(parseGeoUri(`geo:${';'.repeat(size)}`), undefined);
  assert.equal(getFileTypeIcon({} as Record<IconName, IconSrc>, 'a/'.repeat(size)), undefined);
  assert.equal(splitWithSpace(`a${' '.repeat(size)}b`).length, size + 1);
  assert.equal(replaceSpaceWithDash(' '.repeat(size)).length, size);
  // One letter with accents without end is cut short, not drawn whole.
  assert.ok(nameInitials(`a${'\u0301'.repeat(size)}`).length < 100);
  assert.equal(nameInitials(' '.repeat(size)), '\uFFFD');
  assert.ok(performance.now() - start < 200);
});
