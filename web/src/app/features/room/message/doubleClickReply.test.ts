import { test } from 'node:test';
import assert from 'node:assert/strict';
import { doubleClickReplies } from './doubleClickReply';

const element = (matches: string[] = []) => ({
  closest: (selectors: string) =>
    selectors.split(',').some((one) => matches.includes(one.trim())) ? {} : null,
});

test('a double click on the text of a message answers it', () => {
  const text = element();
  const row = { contains: (other: unknown) => other === text };
  assert.equal(doubleClickReplies(row, text), true);
});

test('a double tap in a viewer opened from the message does not', () => {
  const inViewer = element();
  const row = { contains: () => false };
  assert.equal(doubleClickReplies(row, inViewer), false);
});

test('a second tap on a picture, a video or a button does not', () => {
  for (const kind of ['img', 'video', 'button', 'a']) {
    const target = element([kind]);
    const row = { contains: (other: unknown) => other === target };
    assert.equal(doubleClickReplies(row, target), false, kind);
  }
});
