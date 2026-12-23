import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_URL_PREVIEWS, previewedUrls } from './previewedUrls';

const links = (count: number) =>
  Array.from({ length: count }, (_, i) => `https://example.org/${i}`);

test('the first few links of a message have a preview', () => {
  assert.deepEqual(previewedUrls([]), []);
  assert.deepEqual(previewedUrls(links(3)), links(3));
  assert.deepEqual(previewedUrls(links(5000)), links(MAX_URL_PREVIEWS));
});

test('links to people and rooms have none and do not count', () => {
  const mention = 'https://matrix.to/#/@ada:example.org';
  assert.deepEqual(previewedUrls([mention]), []);
  assert.deepEqual(
    previewedUrls([mention, ...links(2), mention, ...links(20).slice(2)]),
    links(MAX_URL_PREVIEWS)
  );
});
