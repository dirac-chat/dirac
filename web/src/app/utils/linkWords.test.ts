import assert from 'node:assert/strict';
import test from 'node:test';
import { inWrittenOrder, otherAddress, saysMoreThanRoom, setsDirection } from './linkWords';

test('a link whose words lead where they say needs no other address', () => {
  const cases: [string, string][] = [
    ['the docs', 'https://example.org/docs'],
    ['https://example.org/docs', 'https://example.org/docs'],
    ['example.org', 'https://example.org/'],
    ['example.org', 'http://www.example.org/docs?a=b'],
    ['www.example.org/docs/', 'https://example.org/docs'],
    ['https://example.org/docs', 'https://example.org/docs?utm_source=a'],
    ['https://example.org/a?b=1', 'https://example.org/a?b=1&c=2'],
    // Shortened, as bridges and other apps show long ones.
    ['https://example.org/a/very/lo…', 'https://example.org/a/very/long/one'],
    ['example.org/a...one', 'https://example.org/a/very/long/one'],
    ['https://example.org/caf%C3%A9', 'https://example.org/café'],
    ['ann@example.org', 'mailto:ann@example.org'],
    ['ann@example.org', 'https://example.org/@ann'],
    // Files and products are not sites.
    ['README.md', 'https://example.com/harbor/README.md'],
    ['main.rs', 'https://example.com/harbor'],
    ['Node.js', 'https://nodejs.org'],
    ['v2.0.0', 'https://example.com/releases'],
    ['#harbor:example.org', 'https://app.example.com/#/room/#harbor:example.org'],
  ];
  cases.forEach(([words, href]) => assert.equal(otherAddress(words, href), undefined, words));
});

test('a link whose words read as another address tells its own', () => {
  const cases: [string, string][] = [
    ['https://example.org', 'https://far.example/'],
    ['example.org', 'https://example.org.far.example/'],
    ['example.org', 'https://example.org@far.example/'],
    ['EXAMPLE.org/docs', 'https://example.org/other'],
    ['https://example.org/ann', 'https://example.org/anna'],
    ['(https://example.org), our site', 'https://far.example/'],
    ['exam\u200Bple.org', 'https://far.example/'],
    ['ｅxample．org', 'https://far.example/'],
    ['http://10.0.0.1/a', 'https://far.example/a'],
    ['ann@example.org', 'mailto:bob@example.org'],
    ['example.org', 'mailto:ann@example.org'],
  ];
  cases.forEach(([words, href]) =>
    assert.equal(otherAddress(words, href), new URL(href).href, words)
  );
  assert.equal(
    otherAddress('example.org', 'https://b\u00FCcher.example/'),
    'https://xn--bcher-kva.example/'
  );
  assert.equal(otherAddress('example.org', 'nothing'), undefined);
});

test('the words of a link to a room say more than its name or an address', () => {
  ['what we said about it', 'the harbor', 'Rules', 'see README.md'].forEach((words) =>
    assert.equal(saysMoreThanRoom(words, 'Harbor'), true, words)
  );
  [
    '',
    ' ',
    '\u200B',
    'Harbor',
    '#harbor',
    '#other:example.org',
    '!id:example.org',
    '@Alice',
    '\u200E@Alice',
    '＠Alice',
    'https://example.org',
    'https://matrix.to/#/#harbor:example.org',
  ].forEach((words) => assert.equal(saysMoreThanRoom(words, 'Harbor'), false, words));
});

test('signs of direction are found, and those that turn letters left out', () => {
  assert.equal(setsDirection('a\u202Eb'), true);
  assert.equal(setsDirection('a\u2067b'), true);
  assert.equal(setsDirection('a \u200F\u05D0 b'), false);
  assert.equal(inWrittenOrder('a\u202Eb\u202Cc'), 'ab\u202Cc');
});
