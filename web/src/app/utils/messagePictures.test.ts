import assert from 'node:assert/strict';
import test from 'node:test';
import { MOST_PICTURES, withFewPictures } from './messagePictures';
import { sanitizeCustomHtml } from './sanitize';

const picture = (id: number | string, words = `:p${id}:`) =>
  `<img data-mx-emoticon src="mxc://example.org/${id}" alt="${words}">`;
const row = (count: number) => Array.from({ length: count }, (_, id) => picture(id)).join(' ');

test('a text keeps its pictures, however often each stands in it', () => {
  const clean = sanitizeCustomHtml(`${row(MOST_PICTURES)}${row(MOST_PICTURES)}<b>a</b>`);
  assert.equal(withFewPictures(clean), clean);
});

test('of very many different pictures the first show, and the others say what they are', () => {
  const late = picture('late', '&lt;b&gt; &quot;late&quot;');
  const clean = sanitizeCustomHtml(
    `<p>${row(1000)}</p><span data-mx-spoiler>${late}</span>${picture(3)}`
  );
  const few = withFewPictures(clean);
  const shown = [...few.matchAll(/src="([^"]*)"/g)].map(([, src]) => src);
  assert.equal(new Set(shown).size, MOST_PICTURES);
  assert.equal(shown.length, MOST_PICTURES + 1, 'one that shows already shows again');
  assert.ok(few.includes(` :p${MOST_PICTURES}: :p${MOST_PICTURES + 1}: `));
  assert.match(few, /<span data-mx-spoiler[^>]*>&lt;b&gt; &quot;late&quot;<\/span>/);
});
