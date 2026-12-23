import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeCustomHtml } from './sanitize';

test('formatting stays, also a lot of it', () => {
  const rainbow = '<font color="#ff0000">a</font>'.repeat(1500);
  assert.equal(sanitizeCustomHtml(rainbow), rainbow);
  const table = `<table>${'<tr><td><b>1</b></td></tr>'.repeat(900)}</table>`;
  assert.equal(sanitizeCustomHtml(table), table);
  const nested = `<b><i><u>${'<p>word</p>'.repeat(1000)}</u></i></b>`;
  assert.equal(sanitizeCustomHtml(nested), nested);
});

test('formatting left open over a very long message is taken off, the rest stays', () => {
  const html = `${'<b>'.repeat(50)}${'<p>word <sub>1</sub></p>'.repeat(1000)}`;
  assert.equal(sanitizeCustomHtml(html), '<p>word <sub>1</sub></p>'.repeat(1000));
});
