import { Editor, Element, NodeEntry, Path, Point, Range, Transforms } from 'slate';
import type { HeadingElement, HeadingLevel } from './slate';
import { BlockType } from './types';

/** The kind of line each block is made of. */
const LINES = {
  [BlockType.BlockQuote]: BlockType.QuoteLine,
  [BlockType.CodeBlock]: BlockType.CodeLine,
  [BlockType.OrderedList]: BlockType.ListItem,
  [BlockType.UnorderedList]: BlockType.ListItem,
} as const;

/** What a line can be: something by itself, or one of the lines of a block. */
export type LineKind = BlockType.Paragraph | BlockType.Heading | keyof typeof LINES;

/** The line that a place is in. */
export const lineAt = (editor: Editor, at: Point): NodeEntry<Element> | undefined =>
  Editor.above(editor, {
    at,
    match: (node) => Element.isElement(node) && Editor.isBlock(editor, node),
  });

/** The kinds of the selected lines, or of the one the caret is in. */
export const selectedKinds = (editor: Editor): Set<string> => {
  const kinds = new Set<string>();
  if (!editor.selection) return kinds;
  const [start, end] = Range.edges(editor.selection);
  // The kind of a line is that of the outermost node it is in.
  editor.children.slice(start.path[0], end.path[0] + 1).forEach((node) => {
    if (Element.isElement(node)) kinds.add(node.type);
  });
  return kinds;
};

/** The level of the first heading among the selected lines. */
export const selectedHeading = (editor: Editor): HeadingLevel | undefined => {
  if (!editor.selection) return undefined;
  const [start, end] = Range.edges(editor.selection);
  const heading = editor.children
    .slice(start.path[0], end.path[0] + 1)
    .find((node) => Element.isElement(node) && node.type === BlockType.Heading);
  return heading && 'level' in heading ? heading.level : undefined;
};

/**
 * Makes the line in which the selection ends one of this kind, and puts the
 * caret there. It leaves the block it was in, of which what was before and
 * after it stays.
 */
export const turnLineInto = (editor: Editor, kind: LineKind, level: HeadingLevel = 1): void => {
  if (!editor.selection) return;
  const caret = Range.end(editor.selection);
  const line = lineAt(editor, caret);
  if (!line) return;
  Editor.withoutNormalizing(editor, () => {
    Transforms.select(editor, caret);
    const moving = Editor.pathRef(editor, line[1]);
    while (moving.current && moving.current.length > 1) {
      Transforms.liftNodes(editor, { at: moving.current });
    }
    const at = moving.unref();
    if (!at) return;
    if (kind === BlockType.Heading) {
      Transforms.setNodes(editor, { type: kind, level }, { at });
      return;
    }
    if ('level' in line[0]) Transforms.unsetNodes<HeadingElement>(editor, 'level', { at });
    if (kind === BlockType.Paragraph) {
      Transforms.setNodes(editor, { type: kind }, { at });
      return;
    }
    Transforms.setNodes(editor, { type: LINES[kind] }, { at });
    Transforms.wrapNodes(editor, { type: kind, children: [] }, { at });
  });
};

/** The same, but a line that is of this kind already becomes a paragraph. */
export const switchLine = (editor: Editor, kind: LineKind, level?: HeadingLevel): void => {
  if (!editor.selection) return;
  const outermost = editor.children[Range.end(editor.selection).path[0]];
  const isOn = Element.isElement(outermost) && outermost.type === kind;
  turnLineInto(editor, isOn ? BlockType.Paragraph : kind, level);
};

/**
 * Backspace at the start of a line: a heading ends, the first and the last
 * line leave their block, and any other joins the line above. Says whether the
 * caret was at such a place.
 */
export const deleteLineStart = (editor: Editor): boolean => {
  const { selection } = editor;
  if (!selection || Range.isExpanded(selection)) return false;
  const line = lineAt(editor, selection.anchor);
  if (!line || !Editor.isStart(editor, selection.anchor, line[1])) return false;
  const [node, path] = line;
  const index = path[path.length - 1];
  const inBlock = path.length > 1;
  const isOutermost = inBlock && (index === 0 || !Editor.hasPath(editor, Path.next(path)));
  if (node.type === BlockType.Heading || isOutermost) turnLineInto(editor, BlockType.Paragraph);
  else if (inBlock || index > 0) editor.deleteBackward('character');
  return true;
};
