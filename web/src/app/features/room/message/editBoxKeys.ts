import type { KeyboardEvent } from 'react';
import { isKeyHotkey } from 'is-hotkey';
import type { Editor } from 'slate';
import { createEmoticonElement, moveCursor } from '../../../components/editor/utils';

/** Whether a key saves the edit, when no letters are being composed. */
export const savesEdit = (evt: KeyboardEvent, enterForNewline: boolean): boolean =>
  isKeyHotkey('mod+enter', evt) || (!enterForNewline && isKeyHotkey('enter', evt));

/** Puts a picked emoji where the caret is, and the caret behind it. */
export const insertPicked = (editor: Editor, key: string, shortcode: string): void => {
  editor.insertNode(createEmoticonElement(key, shortcode));
  moveCursor(editor);
};
