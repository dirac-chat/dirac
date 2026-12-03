/* eslint-disable no-param-reassign */
import { Editor, Node, Point, Text } from 'slate';

const exists = (editor: Editor, point: Point | undefined | null): boolean => {
  if (!point) return true;
  if (!Node.has(editor, point.path)) return false;
  const node = Node.get(editor, point.path);
  return !Text.isText(node) || point.offset <= node.text.length;
};

const lockedEditors = new WeakSet<Editor>();

/**
 * Whether the editor's content is kept as it is. Whatever inserts into an
 * editor from outside it (the emoji board, a name clicked in the timeline, a
 * shared text) asks first, since an insertion places the caret after what it
 * inserted.
 */
export const isEditorLocked = (editor: Editor): boolean => lockedEditors.has(editor);

/**
 * Keeps the editor's content as it is (see `isEditorLocked`). Any change that
 * still comes is dropped, while the caret can move within the content.
 * Returns the unlock, which can be called more than once.
 */
export const lockEditor = (editor: Editor): (() => void) => {
  lockedEditors.add(editor);
  const { apply } = editor;
  const locked: Editor['apply'] = (operation) => {
    if (operation.type !== 'set_selection') return;
    // Not to where a dropped change would have put it.
    const moved = operation.newProperties;
    if (exists(editor, moved?.anchor) && exists(editor, moved?.focus)) apply(operation);
  };
  editor.apply = locked;
  return () => {
    if (editor.apply !== locked) return;
    editor.apply = apply;
    lockedEditors.delete(editor);
  };
};
