import assert from 'node:assert/strict';
import test from 'node:test';
import colorMXID, { cssColorMXID } from './colorMXID';

test('an ID always has the same one of the eight name colors', () => {
  // These are the colors people know each other by: they must not move.
  const colors: [string, number][] = [
    ['', 1],
    ['@alice:example.org', 7],
    ['@bob:example.org', 4],
    ['!room:example.org', 7],
    ['@carol:example.org', 2],
    ['@é:example.org', 2],
  ];
  colors.forEach(([id, color]) => {
    assert.equal(cssColorMXID(id), `--mx-uc-${color}`, id);
    assert.equal(colorMXID(id), `var(--mx-uc-${color})`, id);
  });
});

test('names spread over all eight colors and no other', () => {
  const seen = new Set(
    Array.from({ length: 400 }, (_, i) => cssColorMXID(`@person${i}:example.org`))
  );
  assert.deepEqual(
    Array.from(seen).sort(),
    [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `--mx-uc-${n}`)
  );
});

test('a very long ID has a color too', () => {
  assert.match(cssColorMXID(`@${'\uffff'.repeat(5000)}:example.org`), /^--mx-uc-[1-8]$/);
});
