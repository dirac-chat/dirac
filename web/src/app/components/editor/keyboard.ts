import type { KeyboardEvent } from 'react';
import { Editor, Range } from 'slate';
import { commandShortcuts } from '../../utils/modKey';
import { LineKind, deleteLineStart, selectedKinds, switchLine, turnLineInto } from './blocks';
import { dropFormats, formatsOn, switchFormat } from './formats';
import { pieceBeforeCaret } from './pieces';
import type { HeadingLevel } from './slate';
import { BlockType, MarkType } from './types';

type Pressed = Pick<
  KeyboardEvent<Element>,
  'key' | 'code' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'
>;

/** What a key does with Ctrl, or with Command on a Mac: `true` when it had something to do. */
type Shortcut = (editor: Editor) => boolean;

const isInCode = (editor: Editor): boolean => selectedKinds(editor).has(BlockType.CodeBlock);

const format =
  (one: MarkType): Shortcut =>
  (editor) => {
    if (isInCode(editor)) return false;
    switchFormat(editor, one);
    return true;
  };

const line =
  (kind: LineKind, level?: HeadingLevel): Shortcut =>
  (editor) => {
    switchLine(editor, kind, level);
    return true;
  };

/** Leaves the formats, and once none is on, the block or heading. */
const leave: Shortcut = (editor) => {
  if (!editor.selection) return false;
  const kinds = selectedKinds(editor);
  if (!kinds.has(BlockType.CodeBlock) && formatsOn(editor).length > 0) {
    dropFormats(editor);
    return true;
  }
  if (kinds.has(BlockType.Paragraph)) return false;
  turnLineInto(editor, BlockType.Paragraph);
  return true;
};

/** Each shortcut: the letter it is known by, that letter's place on the keyboard, and what it does. */
const SHORTCUTS: [key: string, code: string, run: Shortcut][] = [
  ['b', 'KeyB', format(MarkType.Bold)],
  ['i', 'KeyI', format(MarkType.Italic)],
  ['u', 'KeyU', format(MarkType.Underline)],
  ['s', 'KeyS', format(MarkType.StrikeThrough)],
  ['[', 'BracketLeft', format(MarkType.Code)],
  ['h', 'KeyH', format(MarkType.Spoiler)],
  ['7', 'Digit7', line(BlockType.OrderedList)],
  ['8', 'Digit8', line(BlockType.UnorderedList)],
  ["'", 'Quote', line(BlockType.BlockQuote)],
  [';', 'Semicolon', line(BlockType.CodeBlock)],
  ['1', 'Digit1', line(BlockType.Heading, 1)],
  ['2', 'Digit2', line(BlockType.Heading, 2)],
  ['3', 'Digit3', line(BlockType.Heading, 3)],
  ['e', 'KeyE', leave],
];
const BY_KEY = new Map(SHORTCUTS.map(([key, , run]) => [key, run]));
const BY_CODE = new Map(SHORTCUTS.map(([, code, run]) => [code, run]));

/**
 * What means something by itself with Ctrl, wherever a layout has it: Latin
 * letters (copy, paste), digits, and the signs that change the size of the page.
 */
const HAS_ITS_OWN_MEANING = /^[a-z0-9+=-]$/;

/**
 * The shortcut of a key: by its letter, and where the layout has other letters
 * or signs, as a Russian or a German one, by where the key is.
 */
const shortcutOf = ({ key, code }: Pressed): Shortcut | undefined => {
  const letter = key.toLowerCase();
  return BY_KEY.get(letter) ?? (HAS_ITS_OWN_MEANING.test(letter) ? undefined : BY_CODE.get(code));
};

/** Backspace right behind a piece, or at the start of a line. Anywhere else it is Slate's. */
const deleteBack = (editor: Editor): boolean => {
  if (!editor.selection || Range.isExpanded(editor.selection)) return false;
  if (!pieceBeforeCaret(editor)) return deleteLineStart(editor);
  editor.deleteBackward('character');
  return true;
};

/**
 * Does what a key does to the formats, the blocks and the start of a line, and
 * says whether it did anything. The key of a format or a block is then kept
 * from the browser already.
 */
export const toggleKeyboardShortcut = (editor: Editor, event: KeyboardEvent<Element>): boolean => {
  const { key, altKey, ctrlKey, metaKey, shiftKey } = event;
  if (altKey || shiftKey) return false;
  if (!ctrlKey && !metaKey) {
    if (key === 'Escape') return leave(editor);
    if (key === 'Backspace') return deleteBack(editor);
    return false;
  }
  const [wanted, other] = commandShortcuts() ? [metaKey, ctrlKey] : [ctrlKey, metaKey];
  if (!wanted || other || !shortcutOf(event)?.(editor)) return false;
  event.preventDefault();
  return true;
};
