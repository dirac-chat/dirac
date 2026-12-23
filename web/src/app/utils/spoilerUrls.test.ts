import test from 'node:test';
import assert from 'node:assert/strict';
import { addressesOf, getSpoileredUrls } from './spoilerUrls';

test('no spoiler markup: empty, without parsing', () => {
  assert.equal(
    getSpoileredUrls('<p>see <a href="https://a.example">https://a.example</a></p>').size,
    0
  );
  assert.equal(getSpoileredUrls(undefined).size, 0);
});

test('links inside a spoiler span are collected with the reason', () => {
  const urls = getSpoileredUrls(
    'ending: <span data-mx-spoiler="finale">he dies https://example.com/leak?x=1 ' +
      '<a href="https://img.example/pic.png">pic</a></span> and https://safe.example'
  );
  assert.deepEqual(
    [...urls.entries()],
    [
      ['https://example.com/leak?x=1', 'finale'],
      ['https://img.example/pic.png', 'finale'],
    ]
  );
});

test('an empty reason attribute maps to undefined', () => {
  const urls = getSpoileredUrls('<span data-mx-spoiler>https://x.example</span>');
  assert.equal(urls.has('https://x.example'), true);
  assert.equal(urls.get('https://x.example'), undefined);
});

test('links outside the span are not spoilered', () => {
  const urls = getSpoileredUrls(
    '<a href="https://open.example">open</a> <span data-mx-spoiler>secret</span>'
  );
  assert.equal(urls.size, 0);
});

test('attribute name is matched case-insensitively', () => {
  assert.equal(
    getSpoileredUrls('<span DATA-MX-SPOILER>https://x.example</span>').has('https://x.example'),
    true
  );
});

test('markup left open is read once', () => {
  const start = performance.now();
  const urls = getSpoileredUrls(
    `<span data-mx-spoiler>https://a.example</span>${'<p><b>word</p>'.repeat(4000)}`
  );
  assert.deepEqual([...urls.keys()], ['https://a.example']);
  assert.ok(performance.now() - start < 1000);
});

test('an address of the plain text that shows only in a spoiler is in it', () => {
  const formatted =
    'see https://a.example/x?b=1&amp;c=2 <span data-mx-spoiler="why"><p><a href="https://b.example/a%20b">it</a></p></span>';
  const urls = getSpoileredUrls(formatted, ['https://a.example/x?b=1&c=2', 'https://b.example/a']);
  assert.equal(urls.has('https://a.example/x?b=1&c=2'), false);
  assert.equal(urls.has('https://b.example/a'), true);
  assert.equal(getSpoileredUrls('<b>none</b>', ['https://b.example']).size, 0);
});

test('the signs around a spoiler are no part of the address in it', () => {
  const body = 'see ||https://a.example/b|| and https://c.example/d||e';
  const formatted = 'see <span data-mx-spoiler>https://a.example/b</span> and https://c.example/d';
  const addresses = addressesOf(body, formatted);
  assert.deepEqual(addresses, ['https://a.example/b', 'https://c.example/d']);
  assert.deepEqual([...getSpoileredUrls(formatted, addresses).keys()], ['https://a.example/b']);
  assert.deepEqual(addressesOf('https://c.example/d||e https://c.example/d||e', undefined), [
    'https://c.example/d||e',
  ]);
});
