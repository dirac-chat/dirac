import {
  Ancestor,
  BaseRange,
  Descendant,
  Editor,
  Element,
  Node,
  Path,
  Point,
  Range,
  Text,
  Transforms,
} from 'slate';
import {
  EDITOR_TO_PENDING_ACTION,
  EDITOR_TO_PENDING_DIFFS,
  EDITOR_TO_PENDING_SELECTION,
  IS_COMPOSING,
} from 'slate-dom';
import type {
  CommandElement,
  EmoticonElement,
  FormattedText,
  MentionElement,
  ParagraphElement,
  PieceElement,
} from './slate';
import { BlockType } from './types';
import { lineAt, turnLineInto } from './blocks';

// --- Making nodes ---------------------------------------------------------------
// An editor takes no node that is in it, or in another one, already: every node
// made here is a new one, down to its text.

/** The text of an empty line, and the one that Slate wants in a piece. */
const emptyText = () => [{ text: '' }];

export const createEmptyLine = (): ParagraphElement => ({
  type: BlockType.Paragraph,
  children: emptyText(),
});

/** A person, a room, or a message in one, by its ID or address. */
export function createMentionElement(
  id: string,
  name: string,
  highlight: boolean,
  eventId?: string,
  viaServers?: string[]
): MentionElement {
  const target = { id, eventId, viaServers };
  return { type: BlockType.Mention, ...target, name, highlight, children: emptyText() };
}

/** An emoji: the character itself, or the address of its picture. */
export function createEmoticonElement(key: string, shortcode: string): EmoticonElement {
  return { type: BlockType.Emoticon, key, shortcode, children: emptyText() };
}

/** A slash command, by its name without the slash. */
export function createCommandElement(command: string): CommandElement {
  return { type: BlockType.Command, command, children: emptyText() };
}

/** Puts a piece where the text of this range stands, and the caret onto it. */
export const replaceWithElement = (
  editor: Editor,
  selectRange: BaseRange,
  element: PieceElement
): void => {
  Editor.withoutNormalizing(editor, () => {
    Transforms.select(editor, selectRange);
    if (Range.isExpanded(selectRange)) Transforms.delete(editor, { hanging: true });
    Transforms.insertNodes(editor, element, { select: true });
  });
};

/** Moves the caret one place on, from a piece to right behind it, where a space can be typed. */
export const moveCursor = (editor: Editor, withSpace?: boolean): void => {
  Transforms.move(editor);
  if (withSpace) editor.insertText(' ');
};

const isEmptyLine = (node: Descendant): boolean => {
  if (!Element.isElement(node) || node.type !== BlockType.Paragraph || 'level' in node)
    return false;
  const [text, ...others] = node.children;
  return others.length === 0 && Object.keys(text).length === 1 && 'text' in text && !text.text;
};

/** Takes away all that stands beside a node, and beside what the node is in. */
const removeOthers = (editor: Editor, path: Path): void => {
  let kept = path;
  path.forEach((_, depth) => {
    const parent = kept.slice(0, depth);
    const { children } = Node.get(editor, parent) as Ancestor;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      if (index !== kept[depth]) Transforms.removeNodes(editor, { at: [...parent, index] });
    }
    kept = [...parent, 0, ...kept.slice(depth + 1)];
  });
};

/**
 * Makes the line of the caret the only one, a paragraph with nothing in it. The
 * line stays the same one on the page: were it another, the keyboard of a phone
 * would start anew, or close. False when there is no such line.
 */
const emptyLineOfCaret = (editor: Editor): boolean => {
  if (editor.children.length === 0) return false;
  const { selection } = editor;
  const caret = selection && Range.end(selection);
  const isThere = caret && Editor.hasPath(editor, caret.path);
  const line = lineAt(editor, isThere ? caret : Editor.start(editor, []));
  if (!line) return false;
  const [{ children }, path] = line;
  const ofCaret = isThere ? caret.path[path.length] : 0;
  const index = Text.isText(children[ofCaret]) ? ofCaret : children.findIndex(Text.isText);
  if (index === -1) return false;
  const { text, ...formats } = children[index] as FormattedText;

  removeOthers(editor, [...path, index]);
  const at = [...path.map(() => 0), 0];
  if (text) editor.apply({ type: 'remove_text', path: at, offset: 0, text });
  const names = Object.keys(formats) as (keyof FormattedText)[];
  if (names.length > 0) Transforms.unsetNodes<FormattedText>(editor, names, { at });
  Transforms.select(editor, { path: at, offset: 0 });
  turnLineInto(editor, BlockType.Paragraph);
  return true;
};

/**
 * Forgets what a keyboard still composes and the editor does not have yet
 * (`heldText.ts`): it would come into whatever the box holds by then.
 */
const forgetHeldText = (editor: Editor): boolean => {
  if (!EDITOR_TO_PENDING_DIFFS.get(editor)?.length) return false;
  EDITOR_TO_PENDING_DIFFS.set(editor, []);
  EDITOR_TO_PENDING_ACTION.delete(editor);
  EDITOR_TO_PENDING_SELECTION.delete(editor);
  IS_COMPOSING.set(editor, false);
  return true;
};

/** Leaves one empty paragraph with the caret in it, whatever the editor held. */
export const resetEditor = (editor: Editor): void => {
  const { children, marks } = editor;
  // Only another line takes such a word off the page: here nothing changes.
  const wasHeld = forgetHeldText(editor);
  Editor.withoutNormalizing(editor, () => {
    // What is so already stays the same object: who compares it sees no change.
    const isEmpty = !wasHeld && children.length === 1 && isEmptyLine(children[0]);
    if (!isEmpty && (wasHeld || !emptyLineOfCaret(editor))) {
      for (let last = children.length - 1; last >= 0; last -= 1) {
        Transforms.removeNodes(editor, { at: [last] });
      }
      Transforms.insertNodes(editor, createEmptyLine(), { at: [0] });
    }
    Transforms.select(editor, Editor.start(editor, [0]));
  });
  if (!marks) return;
  // eslint-disable-next-line no-param-reassign
  editor.marks = null;
  editor.onChange();
};

/** Forgets everything that could be undone or done again. */
export const resetEditorHistory = (editor: Editor): void => {
  // eslint-disable-next-line no-param-reassign
  editor.history = { undos: [], redos: [] };
};

// --- Reading it -----------------------------------------------------------------

/** The word right before the caret, back to a space, a piece or the start of the line. */
export const getPrevWorldRange = (editor: Editor): BaseRange | undefined => {
  const { selection } = editor;
  if (!selection || Range.isExpanded(selection)) return undefined;
  const caret = selection.anchor;
  const line = lineAt(editor, caret);
  // On a piece, the caret is deeper than the texts of the line.
  if (!line || caret.path.length !== line[1].length + 1) return undefined;
  const [{ children }, path] = line;
  const inChild = caret.path[path.length];
  let start: Point | undefined;
  // A change of format parts the text, but not the word.
  for (let index = inChild; index >= 0; index -= 1) {
    const child = children[index];
    if (!Text.isText(child)) break;
    const before = index === inChild ? child.text.slice(0, caret.offset) : child.text;
    const space = before.lastIndexOf(' ');
    if (space + 1 < before.length) start = { path: [...path, index], offset: space + 1 };
    if (space >= 0) break;
  }
  return start && { anchor: start, focus: caret };
};

/** Whether nothing is written: one line without words and pieces, which is in no block. */
export const isEmptyEditor = (editor: Editor): boolean => {
  const [line, ...others] = editor.children;
  return (
    others.length === 0 &&
    Element.isElement(line) &&
    line.children.every((child) => Text.isText(child) && child.text === '')
  );
};

/** The command that the message starts with, which it therefore runs. */
export const findBeginCommand = (editor: Editor): CommandElement | undefined => {
  const [line] = editor.children;
  if (!Element.isElement(line) || line.type !== BlockType.Paragraph) return undefined;
  const first = line.children.find((child) => !Text.isText(child) || child.text.trim() !== '');
  return first && 'type' in first && first.type === BlockType.Command ? first : undefined;
};

export const getBeginCommand = (editor: Editor): string | undefined =>
  findBeginCommand(editor)?.command;
