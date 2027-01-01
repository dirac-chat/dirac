import assert from 'node:assert/strict';
import test from 'node:test';
import { goesToBox, isPasteKey, letterOf } from './keysToBox';

const press = (key: string, more: Partial<KeyboardEvent> = {}) => ({
  key,
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  isComposing: false,
  keyCode: 0,
  ...more,
});

test('letters, digits and signs go to the message box', () => {
  ['a', 'Ä', '7', '?', '/', 'ы', '😀', 'F', 'Dead', 'Process', 'Backspace'].forEach((key) =>
    assert.equal(goesToBox(press(key)), true, key)
  );
});

test('keys that move, scroll or press leave the focus where it is', () => {
  ['F1', 'F12', 'Shift', 'ArrowUp', 'PageDown', 'Home', 'Tab', ' ', 'Enter', 'ContextMenu'].forEach(
    (key) => assert.equal(goesToBox(press(key)), false, key)
  );
});

test('a shortcut is no letter, but a paste is known', () => {
  assert.equal(goesToBox(press('b', { ctrlKey: true })), false);
  assert.equal(goesToBox(press('b', { metaKey: true })), false);
  assert.equal(goesToBox(press('b', { altKey: true })), false);
  assert.equal(isPasteKey(press('v', { ctrlKey: true })), true);
  assert.equal(isPasteKey(press('V', { metaKey: true })), true);
  assert.equal(isPasteKey(press('v')), false);
  assert.equal(isPasteKey(press('v', { ctrlKey: true, altKey: true })), false);
  assert.equal(isPasteKey(press('c', { ctrlKey: true })), false);
});

test('only a key that is a letter already has one', () => {
  assert.equal(letterOf(press('é')), 'é');
  assert.equal(letterOf(press('😀')), '😀');
  assert.equal(letterOf(press('Dead')), undefined);
  assert.equal(letterOf(press('Backspace')), undefined);
  assert.equal(letterOf(press('k', { keyCode: 229 })), undefined);
  assert.equal(letterOf(press('k', { isComposing: true })), undefined);
});
