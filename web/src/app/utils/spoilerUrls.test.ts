import test from 'node:test';
import assert from 'node:assert/strict';
import { getSpoileredUrls } from './spoilerUrls';

test('no spoiler markup: empty, without parsing', () => {
  assert.equal(getSpoileredUrls('<p>see <a href="https://a.example">https://a.example</a></p>').size, 0);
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
