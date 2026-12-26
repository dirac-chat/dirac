import test from 'node:test';
import assert from 'node:assert/strict';
import { Editor } from 'slate';
import { EDITOR_TO_PENDING_DIFFS } from 'slate-dom';
import { editorWith, line } from '../../../../tests/support/slateEditor';
import {
  getHeldWord,
  getWrittenChildren,
  isBoxEmpty,
  isChangeHeld,
  endComposing,
} from './heldText';
import { createMentionElement, resetEditor } from './utils';

const hold = (editor: Editor, path: number[], text: string, start = 0, end = start) =>
  EDITOR_TO_PENDING_DIFFS.set(editor, [{ id: 1, path, diff: { start, end, text } }]);

test('nothing is held of what the editor has', () => {
  const editor = editorWith(line('@ada'));
  assert.equal(getHeldWord(editor), undefined);
  assert.equal(getWrittenChildren(editor), editor.children);
  assert.equal(isChangeHeld(editor), false);
  assert.equal(endComposing(editor), false);
});

test('the word held is the last one, at the place it will have', () => {
  const editor = editorWith(line('one'), line(''));
  hold(editor, [1, 0], 'to @ada');
  assert.deepEqual(getHeldWord(editor), {
    word: '@ada',
    range: { anchor: { path: [1, 0], offset: 3 }, focus: { path: [1, 0], offset: 7 } },
  });
  assert.deepEqual(getWrittenChildren(editor), [line('one'), line('to @ada')]);
  assert.deepEqual(editor.children, [line('one'), line('')]);
  assert.equal(isChangeHeld(editor), true);
  hold(editor, [1, 0], '@ada ');
  assert.equal(getHeldWord(editor), undefined);
});

test('a box is empty only when nothing is held either', () => {
  const editor = editorWith(line(''));
  assert.equal(isBoxEmpty(editor), true);
  hold(editor, [0, 0], 'on my way ');
  assert.equal(isBoxEmpty(editor), false);
});

test('a word goes on over a change of format, but not over a piece', () => {
  const formats = editorWith(line({ text: 'mail', bold: true }, { text: ' ' }));
  hold(formats, [0, 1], '@ada', 0, 1);
  assert.equal(getHeldWord(formats), undefined);
  const piece = editorWith(line(createMentionElement('@ada:example.org', '@Ada', false)));
  hold(piece, [0, 2], '@bram');
  assert.equal(getHeldWord(piece)?.word, '@bram');
});

test('emptying the box forgets what is held, and takes its line off the page', () => {
  const editor = editorWith(line(''));
  const [before] = editor.children;
  hold(editor, [0, 0], 'secret');
  resetEditor(editor);
  assert.equal(isChangeHeld(editor), false);
  assert.deepEqual(editor.children, [line('')]);
  assert.notEqual(editor.children[0], before);
});
