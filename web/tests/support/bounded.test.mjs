import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { within } from './bounded.mjs';

test('a step that never settles gives way to the fallback', async () => {
  const started = Date.now();
  assert.equal(await within(() => new Promise(() => {}), 50, 'gave up'), 'gave up');
  assert.ok(Date.now() - started < 1000);
});

test('a step that settles in time gives its value, and one that fails the fallback', async () => {
  assert.equal(await within(async () => 'shown', 1000), 'shown');
  assert.equal(
    await within(
      async () => {
        throw new Error('gone');
      },
      1000,
      ''
    ),
    ''
  );
});

test('the Android suite bounds every step of its failure diagnostics', () => {
  const text = readFileSync(new URL('../android.app.mjs', import.meta.url), 'utf8');
  const start = text.lastIndexOf('} catch (error) {');
  const failure = text.slice(start, text.indexOf('} finally {', start));
  const lines = failure.split('\n');
  const steps = lines
    .map((line, at) => ({ line, before: lines[at - 1] ?? '' }))
    .filter(({ line }) => /\b(page\.|shot\()/.test(line));
  assert.ok(steps.length >= 3, failure);
  steps.forEach(({ line, before }) =>
    assert.ok(/within\(\(\) =>/.test(line) || /within\($/.test(before.trim()), line)
  );
});
