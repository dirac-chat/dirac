/* eslint-disable no-param-reassign */
import { Descendant, Editor, Element, Range, Text } from 'slate';
import { isPiece, pieceWords } from './pieces';
import { BlockType } from './types';

const BLOCKS: ReadonlySet<string> = new Set([
  BlockType.BlockQuote,
  BlockType.CodeBlock,
  BlockType.OrderedList,
  BlockType.UnorderedList,
]);

const wordsOf = (node: Descendant): string => {
  if (Text.isText(node)) return node.text;
  if (isPiece(node)) return pieceWords(node);
  return node.children.map((child) => wordsOf(child)).join('');
};

/** The selected text for an app that knows nothing of formats, blocks and pieces: a line for each line. */
const copiedText = (editor: Editor): string => {
  const copied = editor.getFragment();
  const lines = copied.flatMap((node) => {
    if (!Element.isElement(node) || !BLOCKS.has(node.type)) return [wordsOf(node)];
    const inBlock = node.children.map((line) => wordsOf(line));
    // An empty line parts a block from what comes after it.
    return copied.length > 1 ? [...inBlock, ''] : inBlock;
  });
  // A part of one line goes into the line it is pasted in.
  return lines.length === 1 ? lines[0] : lines.map((line) => `${line}\n`).join('');
};

/**
 * Has the plain text of a copy say what the box shows. Slate reads it off the
 * page, where it takes the lines of a list for one and finds no words in a
 * picture.
 */
export const withCopiedText = (editor: Editor): Editor => {
  const { setFragmentData } = editor;
  editor.setFragmentData = (data, origin) => {
    setFragmentData(data, origin);
    const { selection } = editor;
    if (!selection || (Range.isCollapsed(selection) && !Editor.void(editor))) return;
    data.setData('text/plain', copiedText(editor));
  };
  return editor;
};
