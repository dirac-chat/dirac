import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearSanitizedHtmlCache,
  getSanitizedCustomHtml,
  getSanitizedHtmlCacheStats,
  SANITIZED_HTML_CACHE_MAX_CHARS,
  SANITIZED_HTML_CACHE_MAX_LENGTH,
} from './sanitizedHtmlCache';

test('sanitizedHtmlCache skips entries above max length and enforces total char budget', () => {
  clearSanitizedHtmlCache();
  const huge = `<p>${'x'.repeat(SANITIZED_HTML_CACHE_MAX_LENGTH)}</p>`;
  const sanitizedHuge = getSanitizedCustomHtml(huge);
  assert.ok(sanitizedHuge.includes('xxxx'));
  assert.deepEqual(getSanitizedHtmlCacheStats(), { entries: 0, chars: 0 });

  // Fill past SANITIZED_HTML_CACHE_MAX_CHARS using valid entries under max length.
  const payload = 'a'.repeat(15_000);
  for (let i = 0; i < 60; i += 1) {
    getSanitizedCustomHtml(`<p>${i}:${payload}</p>`);
  }
  const stats = getSanitizedHtmlCacheStats();
  assert.ok(stats.entries > 0);
  assert.ok(stats.chars <= SANITIZED_HTML_CACHE_MAX_CHARS);

  clearSanitizedHtmlCache();
  assert.deepEqual(getSanitizedHtmlCacheStats(), { entries: 0, chars: 0 });
});
