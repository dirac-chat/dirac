/* eslint-disable no-param-reassign */
import { Editor, Element, Node, Path, Range, Transforms } from 'slate';
import type { PieceElement } from './slate';
import { BlockType } from './types';

const PIECES: ReadonlySet<string> = new Set([
  BlockType.Mention,
  BlockType.Emoticon,
  BlockType.Command,
]);

export const isPiece = (node: Node): node is PieceElement =>
  Element.isElement(node) && PIECES.has(node.type);

/**
 * What a piece shows as words. An old draft can hold one that lacks a field,
 * pasted from another app's editor: it says what is left of it.
 */
export const pieceWords = (piece: Partial<PieceElement>): string => {
  switch (piece.type) {
    case BlockType.Mention:
      return piece.name ?? piece.id ?? '';
    case BlockType.Command:
      return piece.command ? `/${piece.command}` : '';
    case BlockType.Emoticon: {
      if (piece.key && !piece.key.startsWith('mxc://')) return piece.key;
      const shortcode = piece.shortcode?.replace(/^:+|:+$/g, '');
      return shortcode ? `:${shortcode}:` : '';
    }
    default:
      return '';
  }
};

/** The place of the piece right before the caret. */
export const pieceBeforeCaret = (editor: Editor): Path | undefined => {
  const { selection } = editor;
  if (!selection || Range.isExpanded(selection)) return undefined;
  const { path, offset } = selection.anchor;
  if (offset !== 0 || !Path.hasPrevious(path)) return undefined;
  const before = Path.previous(path);
  const node = Node.get(editor, before);
  return isPiece(node) ? before : undefined;
};

/**
 * With the caret on a piece, there is no text to write into. It goes to the
 * nearest one: the text before a mention or an emoji, and the one behind a
 * command, which has to stay the first thing of its message to run. A format
 * that was switched on goes with it, for what is written there.
 */
const stepOffPiece = (editor: Editor): void => {
  const { selection, marks } = editor;
  if (!selection || !Range.isCollapsed(selection)) return;
  const on = Editor.above(editor, { match: isPiece, voids: true });
  if (!on) return;
  const [{ type }, place] = on;
  const beside =
    type === BlockType.Command
      ? Editor.start(editor, Path.next(place))
      : Editor.end(editor, Path.previous(place));
  Transforms.select(editor, beside);
  // Slate forgets the formats that wait where the caret was.
  editor.marks = marks;
};

/** What Slate's functions that write take after what they write. */
type Where = { at?: unknown };

/** Mentions, emoji and commands: single pieces within a line, and what writing and deleting do beside them. */
export const withPieces = (editor: Editor): Editor => {
  const { isInline, isVoid, deleteBackward } = editor;
  editor.isInline = (element) => isPiece(element) || isInline(element);
  editor.isVoid = (element) => isPiece(element) || isVoid(element);

  /** The same function, for which the caret stands where can be written, unless it is told a place. */
  const besidePieces =
    <Given extends [what?: unknown, where?: Where], Result>(write: (...given: Given) => Result) =>
    (...given: Given): Result => {
      if (!given[1]?.at) stepOffPiece(editor);
      return write(...given);
    };
  // Letters and composed words, lines, emoji of the board, and what is pasted.
  editor.insertText = besidePieces(editor.insertText);
  editor.insertBreak = besidePieces(editor.insertBreak);
  editor.insertSoftBreak = besidePieces(editor.insertSoftBreak);
  editor.insertNodes = besidePieces(editor.insertNodes) as Editor['insertNodes'];
  editor.insertFragment = besidePieces(editor.insertFragment);
  editor.insertTextData = besidePieces(editor.insertTextData);

  // Here and not at the key: on Android there is none. The piece goes at once,
  // for one that is selected first takes the keyboard away.
  editor.deleteBackward = (unit) => {
    const piece = unit === 'character' || unit === 'word' ? pieceBeforeCaret(editor) : undefined;
    if (piece) Transforms.removeNodes(editor, { at: piece });
    else deleteBackward(unit);
  };
  return editor;
};
