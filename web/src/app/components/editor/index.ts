// The message box, for the composer and for editing a message.
export { CustomEditor, startEditorWith, useEditor } from './Editor';
export { Toolbar } from './Toolbar';
export { toggleKeyboardShortcut } from './keyboard';
export { BlockType, MarkType } from './types';
export {
  endComposing,
  getHeldWord,
  getWrittenChildren,
  isBoxEmpty,
  isChangeHeld,
} from './heldText';
export {
  createCommandElement,
  createEmoticonElement,
  createMentionElement,
  getBeginCommand,
  getPrevWorldRange,
  isEmptyEditor,
  moveCursor,
  replaceWithElement,
  resetEditor,
  resetEditorHistory,
} from './utils';
export {
  customHtmlEqualsPlainText,
  toMatrixCustomHTML,
  toPlainText,
  trimCommand,
  trimCustomHtml,
} from './output';
export * from './autocomplete';
