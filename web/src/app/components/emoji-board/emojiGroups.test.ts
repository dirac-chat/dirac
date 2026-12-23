import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, useState } from 'react';
import { renderToString } from 'react-dom/server';
import { Icons } from 'folds';
import { useEmojiGroupIcons } from './useEmojiGroupIcons';
import { useEmojiGroupLabels } from './useEmojiGroupLabels';
import { EmojiBoardTab, EmojiType } from './types';

/** What a hook gives on two renders of the same component. */
const twice = <T>(hook: () => T): [T, T] => {
  const given: T[] = [];
  const Probe = () => {
    const [again, setAgain] = useState(false);
    given.push(hook());
    if (!again) setAgain(true);
    return null;
  };
  renderToString(createElement(Probe));
  assert.equal(given.length, 2);
  return [given[0], given[1]];
};

test('each group of emoji has its name, the same object on every render', () => {
  const [first, second] = twice(useEmojiGroupLabels);
  assert.deepEqual(first, {
    People: 'Smileys & People',
    Nature: 'Animals & Nature',
    Food: 'Food & Drinks',
    Activity: 'Activity',
    Travel: 'Travel & Places',
    Object: 'Objects',
    Symbol: 'Symbols',
    Flag: 'Flags',
  });
  assert.equal(first, second);
});

test('each group of emoji has its icon, the same object on every render', () => {
  const [first, second] = twice(useEmojiGroupIcons);
  assert.deepEqual(first, {
    People: Icons.Smile,
    Nature: Icons.Leaf,
    Food: Icons.Cup,
    Activity: Icons.Ball,
    Travel: Icons.Photo,
    Object: Icons.Bulb,
    Symbol: Icons.Peace,
    Flag: Icons.Flag,
  });
  assert.equal(first, second);
});

test('the tabs and the kinds of an item keep their values', () => {
  assert.deepEqual({ ...EmojiBoardTab }, { Emoji: 'Emoji', Sticker: 'Sticker' });
  assert.deepEqual(
    { ...EmojiType },
    { Emoji: 'emoji', CustomEmoji: 'customEmoji', Sticker: 'sticker' }
  );
});
