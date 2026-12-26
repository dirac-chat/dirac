// On Android a word is on the page before the editor has it: Slate takes one
// that a keyboard begins in an empty line, or in a new format, only once the
// keyboard is done with it. Drawing it sooner would take it out of the
// keyboard's hands. Many keyboards are done with a word at the space after it.

import { BaseRange, Descendant, Editor, Element, Node, Path, Text } from 'slate';
import {
  EDITOR_TO_PENDING_ACTION,
  EDITOR_TO_PENDING_DIFFS,
  EDITOR_TO_SCHEDULE_FLUSH,
  IS_COMPOSING,
  applyStringDiff,
} from 'slate-dom';
import { isEmptyEditor } from './utils';

type HeldText = {
  path: Path;
  /** The whole text at that place, as the page shows it. */
  text: string;
  /** How far what was written goes in it. */
  end: number;
};

/** What the page shows and the editor does not have yet. */
const getHeldText = (editor: Editor): HeldText | undefined => {
  const all = EDITOR_TO_PENDING_DIFFS.get(editor);
  const held = all?.[all.length - 1];
  if (!held) return undefined;
  const node = Node.getIf(editor, held.path);
  if (!Text.isText(node)) return undefined;
  const { path, diff } = held;
  return { path, text: applyStringDiff(node.text, diff), end: diff.start + diff.text.length };
};

/** Whether nothing is written in the box, on the page either. */
export const isBoxEmpty = (editor: Editor): boolean =>
  isEmptyEditor(editor) && !getHeldText(editor)?.text;

/** Whether something the user did has yet to reach the editor. */
export const isChangeHeld = (editor: Editor): boolean =>
  !!EDITOR_TO_PENDING_DIFFS.get(editor)?.length || !!EDITOR_TO_PENDING_ACTION.get(editor);

/** The word the caret is behind in the held text, and the place it will have in the editor. */
export const getHeldWord = (editor: Editor): { word: string; range: BaseRange } | undefined => {
  const held = getHeldText(editor);
  if (!held) return undefined;
  const { path, text, end } = held;
  const start = text.lastIndexOf(' ', end - 1) + 1;
  if (start >= end) return undefined;
  if (start === 0 && Path.hasPrevious(path)) {
    // It goes on from a text in another format: no word of its own.
    const before = Node.getIf(editor, Path.previous(path));
    if (Text.isText(before) && /[^ ]$/.test(before.text)) return undefined;
  }
  return {
    word: text.slice(start, end),
    range: { anchor: { path, offset: start }, focus: { path, offset: end } },
  };
};

const withTextAt = (nodes: Descendant[], [index, ...rest]: Path, text: string): Descendant[] =>
  nodes.map((node, at) => {
    if (at !== index) return node;
    if (Element.isElement(node)) {
      return { ...node, children: withTextAt(node.children, rest, text) } as Descendant;
    }
    return { ...node, text };
  });

/** What is written in the box, with the text that is held. */
export const getWrittenChildren = (editor: Editor): Descendant[] => {
  const held = getHeldText(editor);
  return held ? withTextAt(editor.children, held.path, held.text) : editor.children;
};

/**
 * Ends the word a keyboard is composing, before the app does something with the
 * text: the editor gets what is held, and the page shows what the editor has
 * from here on. Slate leaves a composed word alone, and one that was replaced
 * or sent would stay in the box, with what is written next going into it.
 * Whether something was held. Without `drawn`, for one that is called while the
 * page is being drawn, the page follows as soon as that is done.
 */
export const endComposing = (editor: Editor, drawn = true): boolean => {
  const held = !!EDITOR_TO_PENDING_DIFFS.get(editor)?.length;
  if (!held && !IS_COMPOSING.get(editor)) return false;
  // `now` is ours, and on Android alone: see the patch of slate-react.
  const flush = EDITOR_TO_SCHEDULE_FLUSH.get(editor) as
    | { now?: (drawn: boolean) => void }
    | undefined;
  flush?.now?.(drawn);
  return held;
};
