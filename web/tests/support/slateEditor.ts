// An editor for unit tests: the document of the message box without a page.
// Mentions, emoji, commands and links stand within a line, and all but links
// are one piece, as in the message box.

import { Descendant, Editor, Node, Transforms, createEditor } from 'slate';
import { withHistory } from 'slate-history';
import { BlockType } from '../../src/app/components/editor/types';
import type { FormattedText } from '../../src/app/components/editor/slate';

const PIECES = [BlockType.Mention, BlockType.Emoticon, BlockType.Command];
const WITHIN_A_LINE = [...PIECES, BlockType.Link];

type Inline = Extract<Descendant, { type: BlockType.Paragraph }>['children'][number];

/** A line of the message box: words, or words and pieces. */
export const line = (...content: (string | FormattedText | Inline)[]): Descendant => ({
  type: BlockType.Paragraph,
  children: content.map((one) => (typeof one === 'string' ? { text: one } : one)),
});

/** An editor that holds these lines, with the caret at its end. */
export const editorWith = (...children: Descendant[]): Editor => {
  const editor = withHistory(createEditor()) as Editor;
  editor.isInline = (element) => WITHIN_A_LINE.includes(element.type);
  editor.isVoid = (element) => PIECES.includes(element.type);
  editor.children = children.length > 0 ? children : [line('')];
  Editor.normalize(editor, { force: true });
  Transforms.select(editor, Editor.end(editor, []));
  editor.history = { undos: [], redos: [] };
  return editor;
};

/** Puts the caret so many characters into the text at `path`. */
export const caretAt = (editor: Editor, path: number[], offset: number) =>
  Transforms.select(editor, { path, offset });

/** What the editor holds, block by block: `['quote-line in block-quote: words']`. */
export const outline = (editor: Editor): string[] => {
  const lines: string[] = [];
  const read = (node: Descendant, within: string) => {
    if (!('type' in node)) return;
    const level = node.type === BlockType.Heading ? ` ${node.level}` : '';
    const name = `${node.type}${level}`;
    const [first] = node.children;
    if (first && 'type' in first && !WITHIN_A_LINE.includes(first.type)) {
      node.children.forEach((child) => read(child, ` in ${name}`));
    } else {
      lines.push(`${name}${within}: ${Node.string(node)}`);
    }
  };
  editor.children.forEach((node) => read(node, ''));
  return lines;
};
