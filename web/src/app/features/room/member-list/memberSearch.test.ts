import assert from 'node:assert/strict';
import test from 'node:test';
import type { Member } from '../../../../backend/protocol.gen';
import { answers, closestFirst } from './memberSearch';

const member = (displayName: string, id = displayName): Member => ({
  userId: `@${id.toLowerCase().replace(/[^a-z]/g, '')}:example.org`,
  displayName,
  membership: 'joined',
  powerLevel: 0,
  nameAmbiguous: false,
  ignored: false,
});

const names = (typed: string, found: Member[]) =>
  closestFirst(typed, found).map(({ displayName }) => displayName);

test('a last name is a word of its own', () => {
  const found = ['Marshall', 'Tidemarsh', 'Cleo Marsh', 'Marsh'].map((name) => member(name, 'x'));
  assert.deepEqual(names('marsh', found), ['Marsh', 'Cleo Marsh', 'Marshall', 'Tidemarsh']);
  assert.deepEqual(names(' Marsh ', found)[1], 'Cleo Marsh', 'blanks around it are not looked for');
});

test('whom the words name only without spaces comes last, and is not lost', () => {
  const found = [member('Cleo Marsh', 'x'), member('Cleomarsha', 'y'), member('Mar Shall', 'z')];
  assert.deepEqual(names('cleomarsh', found.slice(0, 2)), ['Cleomarsha', 'Cleo Marsh']);
  assert.deepEqual(names('mar sh', [found[0], found[2]]), ['Mar Shall', 'Cleo Marsh']);
  // Among those, the order in which they were found.
  assert.deepEqual(names('m arsh', [...found].reverse()), [
    'Mar Shall',
    'Cleomarsha',
    'Cleo Marsh',
  ]);
});

test('a result is told from that of other words', () => {
  assert.ok(answers('cleomarsh', 'Cleo Marsh '));
  assert.ok(!answers('cleo', 'Cleo Marsh'));
});
