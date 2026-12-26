import React, {
  ClipboardEventHandler,
  FocusEventHandler,
  KeyboardEvent,
  KeyboardEventHandler,
  ReactNode,
  SyntheticEvent,
  forwardRef,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import { Box, Scroll } from 'folds';
import { Descendant, Editor, Transforms, createEditor } from 'slate';
import { EDITOR_TO_PENDING_DIFFS } from 'slate-dom';
import { withHistory } from 'slate-history';
import { Editable, ReactEditor, Slate, withReact } from 'slate-react';
import { shownHeight } from '../../styles/shownHeight';
import { belongsToComposing } from '../../utils/keyboard';
import { guardElementFocus } from '../../utils/touchFocusGuard';
import { withCopiedText } from './copiedText';
import { toggleKeyboardShortcut } from './keyboard';
import { withMentionServers } from './mentionServers';
import { renderElement, renderLeaf, renderPlaceholder } from './nodes';
import { withOwnFragments } from './ownFragment';
import { withPieces } from './pieces';
import { PressFocusContext } from './PieceNodes';
import { createEmptyLine } from './utils';
import * as css from './Editor.css';

const createMessageEditor = (): Editor =>
  [
    // What is pasted is looked at first, before anything else of ours sees it.
    withOwnFragments,
    withMentionServers,
    withPieces,
    withCopiedText,
  ].reduce<Editor>((editor, extend) => extend(editor), withReact(withHistory(createEditor())));

/** An editor that stays the same as long as `scope` does; with another one, a new and empty one. */
export const useEditor = (scope?: string): Editor => {
  const [held, hold] = useState(() => ({ scope, editor: createMessageEditor() }));
  if (held.scope === scope) return held.editor;
  // Already in this render: what was written elsewhere never shows here.
  const next = { scope, editor: createMessageEditor() };
  hold(next);
  return next.editor;
};

/**
 * Gives a new editor its text before it is shown, with the caret at the end
 * and nothing to undo. It can take the focus at once: nothing has to be drawn
 * first, as it would after a change to the editor itself.
 */
export const startEditorWith = (editor: Editor, fragment: Descendant[]): void => {
  const written = createMessageEditor();
  written.children = [createEmptyLine()];
  Transforms.select(written, Editor.start(written, []));
  written.insertFragment(fragment);
  Object.assign(editor, {
    children: written.children,
    selection: { anchor: Editor.end(written, []), focus: Editor.end(written, []) },
  });
};

/**
 * Puts the caret back where the user was writing: the browser puts it at the
 * start of a field that gets the focus by a call. While a change waits to be
 * drawn, the page is behind the editor, which then sees to it itself.
 */
const showCaret = (editor: Editor): void => {
  const { selection, operations } = editor;
  if (!selection || operations.length > 0 || EDITOR_TO_PENDING_DIFFS.get(editor)?.length) return;
  try {
    const anchor = ReactEditor.resolveDOMPoint(editor, selection.anchor);
    const focus = ReactEditor.resolveDOMPoint(editor, selection.focus);
    if (!anchor || !focus) return;
    window.getSelection()?.setBaseAndExtent(...anchor, ...focus);
  } catch {
    // The page does not show that place yet.
  }
};

export type CustomEditorProps = {
  editor: Editor;
  /** The name by which the rest of the app finds the field. */
  editableName?: string;
  /** Over and under the text, as wide as the box. */
  top?: ReactNode;
  bottom?: ReactNode;
  /** Beside its first line. */
  before?: ReactNode;
  after?: ReactNode;
  maxHeight?: string;
  /** What it starts with; read once. */
  initialValue?: Descendant[];
  placeholder?: string;
  readOnly?: boolean;
  /** Whether a press on a mention or an emoji gives the box the focus. */
  focusOnInlineVoidTap?: boolean;
  onKeyDown?: KeyboardEventHandler;
  onKeyUp?: KeyboardEventHandler;
  onChange?: (value: Descendant[]) => void;
  /**
   * Before and after the user writes or deletes, by whatever means: an
   * on-screen keyboard need not tell of any key. After it, the text is on the
   * page, but not always in the editor yet (`heldText.ts`).
   */
  onBeforeWrite?: () => void;
  onWritten?: () => void;
  onPaste?: ClipboardEventHandler;
  onFocus?: FocusEventHandler;
};

/** The message box: the text with what stands around it. The ref is the box itself. */
export const CustomEditor = forwardRef<HTMLDivElement, CustomEditorProps>(
  (
    {
      editor,
      editableName,
      top,
      bottom,
      before,
      after,
      maxHeight = shownHeight(50),
      initialValue,
      placeholder,
      readOnly = false,
      focusOnInlineVoidTap = true,
      onKeyDown,
      onKeyUp,
      onChange,
      onBeforeWrite,
      onWritten,
      onPaste,
      onFocus,
    },
    ref
  ) => {
    // An empty line of its own for each box: two cannot show the same node.
    const [start] = useState(() => initialValue ?? [createEmptyLine()]);

    useLayoutEffect(
      () => guardElementFocus(ReactEditor.toDOMNode(editor, editor), () => showCaret(editor)),
      [editor]
    );

    const beforeWrite = useRef(onBeforeWrite);
    useLayoutEffect(() => {
      beforeWrite.current = onBeforeWrite;
    });
    useLayoutEffect(() => {
      const field = ReactEditor.toDOMNode(editor, editor);
      const tell = () => beforeWrite.current?.();
      // Ahead of Slate, which changes the text as it hears of these.
      field.addEventListener('beforeinput', tell, true);
      field.addEventListener('compositionend', tell, true);
      return () => {
        field.removeEventListener('beforeinput', tell, true);
        field.removeEventListener('compositionend', tell, true);
      };
    }, [editor]);
    // Heard behind Slate, and of the box alone: there can be fields beside it.
    const handleWritten = (evt: SyntheticEvent) => {
      if (evt.target === ReactEditor.toDOMNode(editor, editor)) onWritten?.();
    };

    const handleKeyDown = (evt: KeyboardEvent) => {
      if (belongsToComposing(evt.nativeEvent) || ReactEditor.isComposing(editor)) return;
      onKeyDown?.(evt);
      if (readOnly || evt.isDefaultPrevented()) return;
      if (toggleKeyboardShortcut(editor, evt)) evt.preventDefault();
    };

    return (
      <div
        ref={ref}
        className={css.Editor}
        onInput={handleWritten}
        onCompositionEnd={handleWritten}
      >
        <Slate editor={editor} initialValue={start} onChange={onChange}>
          {top}
          <Box alignItems="Start">
            {before && (
              <Box className={css.Beside} shrink="No" alignItems="Center" gap="100">
                {before}
              </Box>
            )}
            <Scroll
              variant="SurfaceVariant"
              size="300"
              visibility="Hover"
              hideTrack
              style={{ maxHeight }}
            >
              <PressFocusContext.Provider value={focusOnInlineVoidTap}>
                <Editable
                  className={classNames(css.Field, !before && css.AtStart, !after && css.AtEnd)}
                  data-editable-name={editableName}
                  aria-label={placeholder}
                  placeholder={placeholder}
                  readOnly={readOnly}
                  renderElement={renderElement}
                  renderLeaf={renderLeaf}
                  renderPlaceholder={renderPlaceholder}
                  onKeyDown={handleKeyDown}
                  onKeyUp={onKeyUp}
                  onPaste={onPaste}
                  onFocus={onFocus}
                />
              </PressFocusContext.Provider>
            </Scroll>
            {after && (
              <Box className={css.Beside} shrink="No" alignItems="Center" gap="100">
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
CustomEditor.displayName = 'CustomEditor';
