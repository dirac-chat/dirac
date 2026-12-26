import React, { ReactElement, createContext, useCallback, useContext } from 'react';
import { Editor, Path, Transforms } from 'slate';
import {
  ReactEditor,
  RenderElementProps,
  useFocused,
  useSelected,
  useSlateSelector,
  useSlateStatic,
} from 'slate-react';
import { commandShortcuts } from '../../utils/modKey';
import * as css from '../../styles/CustomHtml.css';
import { PackMedia } from '../PackMedia';
import { pieceWords } from './pieces';
import type { CommandElement, EmoticonElement, PieceElement, MentionElement } from './slate';
import { findBeginCommand } from './utils';
import { usePictureHeld } from '../../state/hooks/picturesHeld';

/** Whether a press on a mention or an emoji gives the box the focus. */
export const PressFocusContext = createContext(true);

type PieceProps<Piece extends PieceElement> = Omit<RenderElementProps, 'element'> & {
  element: Piece;
};

/** With the main button, a finger or a pen; on a Mac, Control makes it a press of the second one. */
const isMainPress = (press: MouseEvent): boolean =>
  press.button === 0 && !(press.ctrlKey && commandShortcuts());

/**
 * What a mention or an emoji gets as its `ref`, so that a press puts the caret
 * right behind it. The browser is kept from what it would do itself, which is
 * to select the piece and put the keyboard of a phone away. React listens to
 * touches in a way that cannot keep it from that, so the piece listens itself.
 */
const useCaretBehind = (piece: PieceElement) => {
  const editor = useSlateStatic();
  const givesFocus = useContext(PressFocusContext);

  return useCallback(
    (shown: HTMLElement | null) => {
      if (!shown) return undefined;
      const press = (evt: Event) => {
        const isPointer = evt.type === 'pointerdown';
        // Any other press leaves what is selected to the menu that it opens.
        if (evt instanceof MouseEvent && !isMainPress(evt)) return;
        // Nor does a second finger do anything.
        if (isPointer && !(evt as PointerEvent).isPrimary) return;
        if (evt.cancelable) evt.preventDefault();
        if (!isPointer) return;
        // Before the caret moves: the focus is not given while a change is still to be drawn.
        if (givesFocus) ReactEditor.focus(editor);
        const place = ReactEditor.findPath(editor, piece);
        Transforms.select(editor, Editor.start(editor, Path.next(place)));
      };
      const gone = new AbortController();
      ['touchstart', 'pointerdown', 'mousedown'].forEach((kind) =>
        shown.addEventListener(kind, press, { passive: false, signal: gone.signal })
      );
      return () => gone.abort();
    },
    [editor, piece, givesFocus]
  );
};

/** Whether a piece is marked: the caret is on it, in a box that has the focus. */
const useMarked = (): boolean => {
  const [isOn, hasFocus] = [useSelected(), useFocused()];
  return isOn && hasFocus;
};

type PieceFrameProps = Pick<RenderElementProps, 'attributes' | 'children'> & {
  className?: string;
  /** What is seen of the piece. */
  piece: ReactElement;
  /** The place for the caret stands behind the piece, not before it. */
  caretBehind?: boolean;
};

/**
 * A piece beside the place that Slate keeps for the caret, its `children`.
 * Slate would have none of it edited. Then no caret could stand there, and
 * Android would close its keyboard, so that is left to what is seen of it.
 */
function PieceFrame({ attributes, className, piece, caretBehind, children }: PieceFrameProps) {
  return (
    <span {...attributes} contentEditable={undefined} className={className}>
      {!caretBehind && children}
      {piece}
      {caretBehind && children}
    </span>
  );
}

function Mention({ attributes, element, children }: PieceProps<MentionElement>) {
  const look = css.Mention({ highlight: !!element.highlight, focus: useMarked() });
  const name = (
    <span
      ref={useCaretBehind(element)}
      className={look}
      contentEditable={false}
      data-via={element.viaServers?.join(' ')}
    >
      {pieceWords(element)}
    </span>
  );
  return (
    <PieceFrame attributes={attributes} piece={name}>
      {children}
    </PieceFrame>
  );
}

function Emoticon({ attributes, element, children }: PieceProps<EmoticonElement>) {
  const held = usePictureHeld(element.key);
  const look = css.Emoticon({ focus: useMarked() });
  // It is itself what cannot be edited, and nothing around it is: Chromium's
  // word keys would otherwise go to the start of the line.
  const emoji = (
    <span ref={useCaretBehind(element)} className={look} contentEditable={false}>
      {element.key?.startsWith('mxc://') && !held ? (
        <PackMedia
          className={css.EmoticonImg}
          mxc={element.key}
          size={64}
          alt={element.shortcode}
          draggable={false}
        />
      ) : (
        pieceWords(element)
      )}
    </span>
  );
  return (
    <PieceFrame attributes={attributes} className={css.EmoticonBase} piece={emoji}>
      {children}
    </PieceFrame>
  );
}

function Command({ attributes, element, children }: PieceProps<CommandElement>) {
  // With a word before it, it does not run, and nothing else of it changes then.
  const active = useSlateSelector((editor) => findBeginCommand(editor) === element);
  const look = css.Command({ active, focus: useMarked() });
  const name = (
    <span className={look} contentEditable={false}>
      {pieceWords(element)}
    </span>
  );
  return (
    <PieceFrame attributes={attributes} piece={name} caretBehind>
      {children}
    </PieceFrame>
  );
}

export { Mention, Emoticon, Command };
