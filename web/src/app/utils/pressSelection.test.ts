import assert from 'node:assert/strict';
import test from 'node:test';

// The page, as far as the module looks at it.
const listeners = new Map<string, (evt: unknown) => void>();
const text = { nodeName: '#text' };
const page = { from: 0, to: 0 };
const select = (from: number, to: number) => Object.assign(page, { from, to });
Object.assign(globalThis, {
  window: {
    addEventListener: (type: string, listener: (evt: unknown) => void) =>
      listeners.set(type, listener),
    getSelection: () => ({
      anchorNode: text,
      anchorOffset: page.from,
      focusNode: text,
      focusOffset: page.to,
      isCollapsed: page.from === page.to,
      removeAllRanges: () => select(0, 0),
    }),
  },
});
const press = (pointerType: string, button: number, ctrlKey = false) =>
  listeners.get('pointerdown')?.({ pointerType, button, ctrlKey });

// Imported once the page is there.
test('the word that a press for a menu selects is not of the user', async () => {
  const { dropPressSelection, userHasSelection } = await import('./pressSelection');
  assert.equal(userHasSelection(), false);

  // The right button, also of a pen, and a Mac's main one with Control.
  const forMenu: [string, number, boolean][] = [
    ['mouse', 2, false],
    ['pen', 2, false],
    ['mouse', 0, true],
  ];
  forMenu.forEach(([pointerType, button, ctrlKey]) => {
    select(0, 0);
    press(pointerType, button, ctrlKey);
    select(3, 8);
    assert.equal(userHasSelection(), false);
    dropPressSelection();
    assert.deepEqual(page, { from: 0, to: 0 });
  });

  // Selected before, and pressed within it: it stays the user's.
  press('mouse', 0);
  select(2, 20);
  assert.equal(userHasSelection(), true);
  press('mouse', 2);
  assert.equal(userHasSelection(), true);
  dropPressSelection();
  assert.deepEqual(page, { from: 2, to: 20 });

  // Pressed beside it, where the press selects another word.
  select(30, 34);
  assert.equal(userHasSelection(), false);

  // By the keyboard or a finger the word is the user's.
  listeners.get('keydown')?.({ key: 'ContextMenu' });
  assert.equal(userHasSelection(), true);
  select(0, 0);
  press('touch', 0);
  select(3, 8);
  assert.equal(userHasSelection(), true);
});
