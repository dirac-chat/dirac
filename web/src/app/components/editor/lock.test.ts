import test from 'node:test';
import assert from 'node:assert/strict';
import { createEditor, Editor, Transforms } from 'slate';
import { isEditorLocked, lockEditor } from './lock';

const editorWith = (text: string) => {
  const editor = createEditor();
  editor.children = [{ type: 'paragraph', children: [{ text }] } as never];
  Transforms.select(editor, Editor.end(editor, []));
  return editor;
};

test('a locked editor keeps its content, whatever inserts into it', () => {
  const editor = editorWith('cut once');
  const { children } = editor;
  const unlock = lockEditor(editor);
  assert.ok(isEditorLocked(editor));
  editor.insertText(' exactly');
  Transforms.delete(editor, { at: Editor.range(editor, []) });
  Transforms.insertFragment(editor, [
    { type: 'paragraph', children: [{ text: 'shared' }] } as never,
  ]);
  assert.equal(editor.children, children);
  assert.equal(Editor.string(editor, []), 'cut once');
  // The caret still moves.
  Transforms.select(editor, Editor.start(editor, []));
  assert.deepEqual(editor.selection?.anchor.offset, 0);
  unlock();
  unlock();
  assert.ok(!isEditorLocked(editor));
  editor.insertText('just ');
  assert.equal(Editor.string(editor, []), 'just cut once');
});
