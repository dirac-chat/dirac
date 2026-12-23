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

test('an ID of any script, and none at all, keeps its color', () => {
  const colors: [string | undefined, number][] = [
    [undefined, 1],
    // Counted by hand: 97 is a 2, and 31 times 97 with 98 is 3105, a 2 too.
    ['a', 2],
    ['ab', 2],
    // An emoji counts as its two halves: 55357 times 31 and 56832.
    ['\u{1F600}', 4],
    // Long enough for the number to pass 32 bits many times.
    ['@somebody.with.a.long.name:chat.example.org', 5],
  ];
  colors.forEach(([id, color]) => assert.equal(cssColorMXID(id as string), `--mx-uc-${color}`, id));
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
