import assert from 'node:assert/strict';
import test from 'node:test';
import { readFlags } from './commandFlags';

const reason = (typed: string) => readFlags(typed, ['r']);

test('a reason goes on to the end of the line', () => {
  [
    'spam',
    'he said -no and left',
    'see -5 and - so on',
    'use -r instead',
    'a -past thing -t too',
  ].forEach((text) =>
    assert.deepEqual(reason(`@ann:example.org -r ${text}`), {
      content: '@ann:example.org',
      flags: { r: text },
    })
  );
});

test('only a flag the command knows ends what stands before it', () => {
  assert.deepEqual(reason('@ann:example.org -x @bob:example.org -r why'), {
    content: '@ann:example.org -x @bob:example.org',
    flags: { r: 'why' },
  });
  assert.deepEqual(reason('@ann-r:example.org'), { content: '@ann-r:example.org', flags: {} });
});

test('several flags come in any order, and may be empty', () => {
  const known = ['past', 't', 'r'] as const;
  assert.deepEqual(readFlags('@ann:example.org -r two words -past 2h -t m.sticker', known).flags, {
    r: 'two words',
    past: '2h',
    t: 'm.sticker',
  });
  assert.deepEqual(readFlags('-past -r', known), { content: '', flags: { past: '', r: '' } });
});
