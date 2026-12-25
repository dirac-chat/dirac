/* eslint-disable no-param-reassign */
import React, {
  ClipboardEventHandler,
  FocusEventHandler,
  KeyboardEventHandler,
  ReactNode,
  forwardRef,
  useCallback,
  useEffect,
  useState,
} from 'react';
import { Box, Scroll, Text } from 'folds';
import {
  Descendant,
  Editor,
  Element as SlateElement,
  Node as SlateNode,
  Path,
  Range,
  Transforms,
  createEditor,
} from 'slate';
import {
  Slate,
  Editable,
  withReact,
  RenderLeafProps,
  RenderElementProps,
  RenderPlaceholderProps,
  ReactEditor,
} from 'slate-react';
import { withHistory } from 'slate-history';
import { BlockType } from './types';
import { RenderElement, RenderLeaf } from './Elements';
import { CustomElement } from './slate';
import * as css from './Editor.css';
import { toggleKeyboardShortcut } from './keyboard';
import { withMentionServers } from './mentionServers';
import { withOwnFragments } from './ownFragment';
import { guardElementFocus } from '../../utils/touchFocusGuard';
import { shownHeight } from '../../styles/shownHeight';

// Each editor needs its own node objects: Slate maps a node to one parent
// editor, so a shared empty paragraph makes findPath throw in the other one.
const createInitialValue = (): CustomElement[] => [
  {
    type: BlockType.Paragraph,
    children: [{ text: '' }],
  },
];

/**
 * A field focused from outside, as when a dialog or a menu over it closes, has
 * its caret at the start. Puts it back where the user was writing.
 */
const restoreCaret = (editor: Editor) => {
  // With changes still to be drawn, the editor puts the caret itself.
  if (!editor.selection || editor.operations.length > 0) return;
  let range: globalThis.Range;
  try {
    range = ReactEditor.toDOMRange(editor, editor.selection);
  } catch {
    // The text on screen is not the editor's yet.
    return;
  }
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
};

const withInline = (editor: Editor): Editor => {
  const { isInline } = editor;

  editor.isInline = (element) =>
    [BlockType.Mention, BlockType.Emoticon, BlockType.Link, BlockType.Command].includes(
      element.type
    ) || isInline(element);

  return editor;
};

const withVoid = (editor: Editor): Editor => {
  const { isVoid } = editor;

  editor.isVoid = (element) =>
    [BlockType.Mention, BlockType.Emoticon, BlockType.Command].includes(element.type) ||
    isVoid(element);

  return editor;
};

// Backspacing an inline-void emoji: Slate's default first SELECTS the void (the
// browser then selects its <img> — the "white border" — which is a non-text
// selection, so Android closes the soft keyboard) and only deletes on a second
// press. When the caret sits immediately after an inline void, delete that void
// in one press instead, leaving the caret in place — no selection, no keyboard
// close, no caret skip.
const withInlineVoidDeleteFix = (editor: Editor): Editor => {
  const { deleteBackward } = editor;
  editor.deleteBackward = (unit) => {
    const { selection } = editor;
    if (selection && Range.isCollapsed(selection)) {
      const { path, offset } = selection.anchor;
      const index = path[path.length - 1];
      if (offset === 0 && index > 0) {
        const prevPath = Path.previous(path);
        const prevNode = SlateNode.get(editor, prevPath);
        if (
          SlateElement.isElement(prevNode) &&
          editor.isInline(prevNode) &&
          editor.isVoid(prevNode)
        ) {
          Transforms.removeNodes(editor, { at: prevPath });
          return;
        }
      }
    }
    deleteBackward(unit);
  };
  return editor;
};

/**
 * A piece, such as an emoji or a mention, is a stop of its own for the arrow
 * keys, and Slate drops what is written on one. It is written beside it, where
 * the caret is seen: before an emoji or a mention, and behind a command.
 */
const withWritingBesidePieces = (editor: Editor): Editor => {
  const { insertText, insertNode, insertFragment, insertBreak, insertSoftBreak, insertData } =
    editor;
  const stepOffPiece = () => {
    const { selection, marks } = editor;
    if (!selection || !Range.isCollapsed(selection)) return;
    const piece = Editor.void(editor, { at: selection });
    if (!piece || !editor.isInline(piece[0])) return;
    const [element, path] = piece;
    const beside =
      element.type === BlockType.Command
        ? Editor.start(editor, Path.next(path))
        : Editor.end(editor, Path.previous(path));
    Transforms.select(editor, beside);
    // A format chosen on the piece is for what is written now.
    editor.marks = marks;
  };
  editor.insertText = (text, options) => {
    if (!options?.at) stepOffPiece();
    insertText(text, options);
  };
  editor.insertNode = (node, options) => {
    if (!options?.at) stepOffPiece();
    insertNode(node, options);
  };
  editor.insertFragment = (fragment, options) => {
    if (!options?.at) stepOffPiece();
    insertFragment(fragment, options);
  };
  editor.insertBreak = () => {
    stepOffPiece();
    insertBreak();
  };
  editor.insertSoftBreak = () => {
    stepOffPiece();
    insertSoftBreak();
  };
  editor.insertData = (data) => {
    stepOffPiece();
    insertData(data);
  };
  return editor;
};

const createRoomEditor = (): Editor =>
  withMentionServers(
    withWritingBesidePieces(
      withInlineVoidDeleteFix(
        withInline(withVoid(withOwnFragments(withReact(withHistory(createEditor())))))
      )
    )
  );

export const useEditor = (scope?: string): Editor => {
  const [state, setState] = useState(() => ({ scope, editor: createRoomEditor() }));
  if (state.scope !== scope) {
    // A new scope starts with a fresh document, history and selection.
    const editor = createRoomEditor();
    setState({ scope, editor });
    return editor;
  }
  return state.editor;
};

/**
 * Gives a new editor, before it is shown, the document a fresh one gets when
 * `fragment` is inserted in it, with the caret at its end. The editor then
 * starts with it, so nothing is pending when it takes focus: a focus while
 * changes are pending waits for a later turn, and what is typed until then
 * goes to the field focused before. Pass `editor.children` as
 * `initialValue` to the `CustomEditor` that shows it.
 */
export const startEditorWith = (editor: Editor, fragment: Descendant[]): void => {
  const scratch = createRoomEditor();
  scratch.children = createInitialValue();
  Transforms.select(scratch, Editor.end(scratch, []));
  scratch.insertFragment(fragment);
  editor.children = scratch.children;
  editor.selection = scratch.selection;
};

export type EditorChangeHandler = (value: Descendant[]) => void;
type CustomEditorProps = {
  editableName?: string;
  top?: ReactNode;
  bottom?: ReactNode;
  before?: ReactNode;
  after?: ReactNode;
  maxHeight?: string;
  editor: Editor;
  /** The document it starts with (see `startEditorWith`); empty by default. */
  initialValue?: Descendant[];
  placeholder?: string;
  readOnly?: boolean;
  /** Keep external keyboard panels/search focused while moving the token insertion point. */
  focusOnInlineVoidTap?: boolean;
  onKeyDown?: KeyboardEventHandler;
  onKeyUp?: KeyboardEventHandler;
  onChange?: EditorChangeHandler;
  onPaste?: ClipboardEventHandler;
  onFocus?: FocusEventHandler;
};
export const CustomEditor = forwardRef<HTMLDivElement, CustomEditorProps>(
  (
    {
      editableName,
      top,
      bottom,
      before,
      after,
      maxHeight = shownHeight(50),
      editor,
      initialValue: startWith,
      placeholder,
      readOnly,
      focusOnInlineVoidTap = true,
      onKeyDown,
      onKeyUp,
      onChange,
      onPaste,
      onFocus,
    },
    ref
  ) => {
    const [initialValue] = useState(() => startWith ?? createInitialValue());
    const renderElement = useCallback(
      (props: RenderElementProps) => (
        <RenderElement {...props} focusOnInlineVoidTap={focusOnInlineVoidTap} />
      ),
      [focusOnInlineVoidTap]
    );

    const renderLeaf = useCallback((props: RenderLeafProps) => <RenderLeaf {...props} />, []);

    // A focus call on this field, ours or Slate's, does nothing while a
    // full-screen view lies over it on a touch device.
    const [editable, setEditable] = useState<HTMLDivElement | null>(null);
    useEffect(
      () => (editable ? guardElementFocus(editable, () => restoreCaret(editor)) : undefined),
      [editable, editor]
    );

    const handleKeydown: KeyboardEventHandler = useCallback(
      (evt) => {
        // IMEs can send key events while replacing text. Let Slate's input
        // manager finish composition before running app shortcuts or submit.
        if (evt.nativeEvent.isComposing || evt.keyCode === 229 || ReactEditor.isComposing(editor)) {
          return;
        }
        onKeyDown?.(evt);
        if (evt.defaultPrevented) return;
        const shortcutToggled = toggleKeyboardShortcut(editor, evt);
        if (shortcutToggled) evt.preventDefault();
      },
      [editor, onKeyDown]
    );

    const renderPlaceholder = useCallback(
      ({ attributes, children }: RenderPlaceholderProps) => (
        <span {...attributes} className={css.EditorPlaceholderContainer}>
          {/* Inner component to style the actual text position and appearance */}
          <Text as="span" className={css.EditorPlaceholderTextVisual} truncate>
            {children}
          </Text>
        </span>
      ),
      []
    );

    return (
      <div className={css.Editor} ref={ref}>
        <Slate editor={editor} initialValue={initialValue} onChange={onChange}>
          {top}
          <Box alignItems="Start">
            {before && (
              <Box className={css.EditorOptions} alignItems="Center" gap="100" shrink="No">
                {before}
              </Box>
            )}
            <Scroll
              className={css.EditorTextareaScroll}
              variant="SurfaceVariant"
              style={{ maxHeight }}
              size="300"
              visibility="Hover"
              hideTrack
            >
              <Editable
                ref={setEditable}
                readOnly={readOnly}
                data-editable-name={editableName}
                className={css.EditorTextarea}
                aria-label={placeholder}
                placeholder={placeholder}
                renderPlaceholder={renderPlaceholder}
                renderElement={renderElement}
                renderLeaf={renderLeaf}
                onKeyDown={handleKeydown}
                onKeyUp={onKeyUp}
                onPaste={onPaste}
                onFocus={onFocus}
              />
            </Scroll>
            {after && (
              <Box className={css.EditorOptions} alignItems="Center" gap="100" shrink="No">
                {after}
              </Box>
            )}
          </Box>
          {bottom}
        </Slate>
      </div>
    );
  }
);
