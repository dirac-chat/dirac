import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Editor } from 'slate';
import { caretAt, editorWith, line, outline } from '../../../../../tests/support/slateEditor';
import { createEmoticonElement } from '../../../components/editor/utils';
import { addToBox, fillBox, wordsIn } from './boxText';

const link = (name: string) => [line(`https://example.org/${name}`)];
const said = (editor: Editor) => outline(editor).map((one) => one.replace(/^paragraph: /, ''));

test('the box holds what it is given and nothing else, with nothing to undo', () => {
  const editor = editorWith(line('Before'), line('and more'));
  const text = [line('One'), line('Two')];
  fillBox(editor, text);
  assert.deepEqual(said(editor), ['One', 'Two']);
  assert.deepEqual(editor.selection?.focus, Editor.end(editor, []));
  assert.equal(editor.history.undos.length, 0);
  // Its nodes are its own.
  editor.insertText('!');
  assert.deepEqual(text, [line('One'), line('Two')]);

  fillBox(editor, []);
  assert.deepEqual(wordsIn(editor), []);
  assert.deepEqual(said(editor), ['']);
});

test('words that are handed in keep clear of the words around them', () => {
  const editor = editorWith();
  addToBox(editor, link('one'));
  addToBox(editor, link('two'));
  assert.deepEqual(said(editor), ['https://example.org/one https://example.org/two']);

  const between = editorWith(line('beforeafter'));
  caretAt(between, [0, 0], 'before'.length);
  addToBox(between, [line('middle')]);
  assert.deepEqual(said(between), ['before middle after']);
  between.insertText('!');
  assert.deepEqual(said(between), ['before middle! after']);

  // Where there is a space already, none is added.
  const spaced = editorWith(line('before '));
  addToBox(spaced, [line('after')]);
  assert.deepEqual(said(spaced), ['before after']);
});

test('nothing that is selected goes for them', () => {
  const editor = editorWith(line('keep me'));
  editor.select({ anchor: { path: [0, 0], offset: 0 }, focus: { path: [0, 0], offset: 4 } });
  addToBox(editor, [line('too')]);
  assert.deepEqual(said(editor), ['keep too me']);
});

test('an emoji counts as a word', () => {
  const editor = editorWith(line('', createEmoticonElement('👍', 'thumbsup'), ''));
  addToBox(editor, [line('after')]);
  assert.match(said(editor)[0], / after$/);
});
