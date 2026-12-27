import { Descendant, Editor, Element, Node, Path, Point, Range, Text, Transforms } from 'slate';
import { endComposing, getWrittenChildren, isBoxEmpty } from '../../../components/editor/heldText';
import { resetEditor, resetEditorHistory } from '../../../components/editor/utils';

/** Nodes of its own for whoever puts them into an editor, which takes none that is in another. */
export const copyOf = (nodes: Descendant[]): Descendant[] =>
  JSON.parse(JSON.stringify(nodes)) as Descendant[];

/** What is written in the box, also what a keyboard still composes; nothing when it is empty. */
export const wordsIn = (editor: Editor): Descendant[] =>
  isBoxEmpty(editor) ? [] : copyOf(getWrittenChildren(editor));

export const sameText = (one: Descendant[], other: Descendant[]): boolean =>
  one === other || JSON.stringify(one) === JSON.stringify(other);

/** Has the message box hold this and nothing else, with the caret at its end and nothing to undo. */
export const fillBox = (editor: Editor, text: Descendant[]): void => {
  if (sameText(editor.children, text)) {
    // One of an older version may hold what does not belong together any more.
    Editor.normalize(editor, { force: true });
  } else {
    resetEditor(editor);
    if (text.length > 0) {
      Editor.withoutNormalizing(editor, () => {
        Transforms.insertNodes(editor, copyOf(text), { at: [0] });
        Transforms.removeNodes(editor, { at: [text.length] });
      });
    }
  }
  Transforms.select(editor, Editor.end(editor, []));
  resetEditorHistory(editor);
};

/** Whether a word, or a piece as an emoji, stands right before or behind a place in the text. */
const touchesWord = (editor: Editor, at: Point, side: 'before' | 'behind'): boolean => {
  const line = Editor.above(editor, {
    at,
    match: (node) => Element.isElement(node) && Editor.isBlock(editor, node),
    mode: 'lowest',
  });
  if (!line) return false;
  const [, path] = line;
  const node = Node.get(editor, at.path);
  if (!Text.isText(node)) return false;
  const isAtEdge = side === 'before' ? at.offset === 0 : at.offset === node.text.length;
  const next =
    side === 'before' ? at.path[at.path.length - 1] - 1 : at.path[at.path.length - 1] + 1;
  if (isAtEdge && next >= 0) {
    const neighbor = Node.getIf(editor, [...Path.parent(at.path), next]);
    if (neighbor && !Text.isText(neighbor)) return true;
  }
  if (side === 'before') {
    return /\S$/.test(Editor.string(editor, { anchor: Editor.start(editor, path), focus: at }));
  }
  return /^\S/.test(Editor.string(editor, { anchor: at, focus: Editor.end(editor, path) }));
};

/** The same of nodes that are about to be put in. */
const beginsWithWord = ([first]: Descendant[]): boolean => {
  if (!Element.isElement(first)) return !!first && /^\S/.test(Node.string(first));
  const [start, piece] = first.children;
  if (Text.isText(start) && start.text === '' && piece && !Text.isText(piece)) return true;
  return /^\S/.test(Node.string(first));
};
const endsWithWord = (nodes: Descendant[]): boolean => {
  const last = nodes[nodes.length - 1];
  if (!Element.isElement(last)) return !!last && /\S$/.test(Node.string(last));
  const [piece, end] = last.children.slice(-2);
  if (Text.isText(end) && end.text === '' && piece && !Text.isText(piece)) return true;
  return /\S$/.test(Node.string(last));
};

/** Adds words where the caret is, or at the end when it is nowhere, clear of the words around it. */
export const addToBox = (editor: Editor, text: Descendant[]): void => {
  if (isBoxEmpty(editor)) {
    fillBox(editor, text);
    return;
  }
  endComposing(editor);
  Editor.withoutNormalizing(editor, () => {
    const { selection } = editor;
    // Nothing that is selected goes for them.
    const at = selection ? Range.end(selection) : Editor.end(editor, []);
    Transforms.select(editor, at);
    if (touchesWord(editor, at, 'before') && beginsWithWord(text)) {
      Transforms.insertText(editor, ' ');
    }
    const isBeforeWord = touchesWord(editor, editor.selection?.focus ?? at, 'behind');
    Transforms.insertFragment(editor, copyOf(text));
    if (isBeforeWord && endsWithWord(text)) {
      const end = editor.selection?.focus;
      Transforms.insertText(editor, ' ');
      if (end) Transforms.select(editor, end);
    }
  });
};
