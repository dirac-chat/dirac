import {
  FocusEvent,
  MouseEvent,
  RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';
import type { RectCords } from 'folds';
import { isKeyHotkey } from 'is-hotkey';
import { Editor, Transforms } from 'slate';
import { ReactEditor } from 'slate-react';
import { createEmoticonElement, endComposing, moveCursor } from '../../../components/editor';
import { isEditorLocked } from '../../../components/editor/lock';
import { EmojiBoardTab } from '../../../components/emoji-board';
import { useKeyboardHeight } from '../../../hooks/useKeyboardHeight';
import { useModalHistoryClose } from '../../../hooks/useModalHistoryClose';
import { takeEscape } from '../../../utils/escapeTaken';
import { belongsToComposing } from '../../../utils/keyboard';
import { pointerInput } from '../../../utils/pointerInput';
import { isInLayer } from './layers';

/** How long the board waits for the keyboard that takes its place. */
const KEYBOARD_WAIT_MS = 500;

type EmojiBoardOptions = {
  editor: Editor;
  /** Whether it takes the keyboard's place in the page, as on a device that is touched. */
  isInline: boolean;
  /** The button it opens at otherwise. */
  buttonRef: RefObject<HTMLElement | null>;
  /** What is as wide as the place in which a drop is taken: `inert` while the room is left. */
  zoneRef: RefObject<HTMLElement | null>;
  onInlineOpenChange?: (open: boolean) => void;
};

/** The board of emoji and stickers of the message box: whether it is open, on which tab, and how it goes. */
export const useEmojiBoard = ({
  editor,
  isInline,
  buttonRef,
  zoneRef,
  onInlineOpenChange,
}: EmojiBoardOptions) => {
  const [tab, setTab] = useState<EmojiBoardTab>();
  const [anchor, setAnchor] = useState<RectCords>();
  const [isSearched, setIsSearched] = useState(false);
  const isOpen = tab !== undefined;
  const isOpenInline = isInline && isOpen;
  const keyboard = useKeyboardHeight();
  const closing = useRef<number>(undefined);

  const shut = useCallback(() => {
    window.clearTimeout(closing.current);
    closing.current = undefined;
    setTab(undefined);
    setAnchor(undefined);
    setIsSearched(false);
  }, []);
  useEffect(() => () => window.clearTimeout(closing.current), []);

  /** Brings the keyboard first, and has the board go once that is there. */
  const giveWay = useCallback(() => {
    if (closing.current !== undefined) return;
    closing.current = window.setTimeout(shut, KEYBOARD_WAIT_MS);
  }, [shut]);
  const keyboardIsUp = keyboard.keyboardHeight > 0;
  useEffect(() => {
    if (keyboardIsUp && closing.current !== undefined) shut();
  }, [keyboardIsUp, shut]);

  const close = useCallback(() => {
    if (!isInline) {
      shut();
      // The emoji has to be in the page first: with the focus now, the editor
      // would put the caret where there is nothing yet.
      requestAnimationFrame(() => ReactEditor.focus(editor));
      return;
    }
    // No keyboard comes for who has a mouse.
    if (pointerInput() === 'mouse') shut();
    else giveWay();
    ReactEditor.focus(editor);
  }, [isInline, shut, giveWay, editor]);

  const press = useCallback(
    (on: EmojiBoardTab, isSame: boolean) => {
      if (isOpen && isSame) {
        close();
        return;
      }
      if (!isOpen) {
        window.clearTimeout(closing.current);
        closing.current = undefined;
        // Where a pressed button does not take the focus, the text still has it.
        if (isInline && ReactEditor.isFocused(editor)) ReactEditor.blur(editor);
        else setAnchor(buttonRef.current?.getBoundingClientRect());
      }
      setTab(on);
    },
    [isOpen, close, isInline, buttonRef, editor]
  );

  useModalHistoryClose('room-input-emoji', shut, isOpenInline);

  const tellOpen = useEffectEvent((open: boolean) => onInlineOpenChange?.(open));
  useEffect(() => {
    if (!isOpenInline) return undefined;
    tellOpen(true);
    return () => tellOpen(false);
  }, [isOpenInline]);

  // Nothing in the page has the focus while it stands in the keyboard's place.
  useEffect(() => {
    if (!isOpenInline) return undefined;
    const onKeyDown = (evt: KeyboardEvent) => {
      if (!isKeyHotkey('escape', evt) || belongsToComposing(evt) || isInLayer(evt.target)) return;
      takeEscape(evt);
      evt.preventDefault();
      evt.stopPropagation();
      if (evt.repeat) return;
      // Whoever has this key has a keyboard already.
      shut();
      ReactEditor.focus(editor);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpenInline, shut, editor]);

  /** The text gets the focus, and so the keyboard comes, while the board is open. */
  const onTextFocus = useCallback(() => {
    if (isOpenInline) giveWay();
  }, [isOpenInline, giveWay]);

  const isField = (target: EventTarget) =>
    target instanceof Element && target.closest('input, textarea') !== null;
  /** For the board in the page: what has the focus in it. */
  const inlineProps = {
    onFocus: (evt: FocusEvent) => setIsSearched(isField(evt.target)),
    onBlur: () => setIsSearched(false),
    // A press on anything but a field leaves the focus where it is.
    onMouseDown: (evt: MouseEvent) => {
      if (!isField(evt.target)) evt.preventDefault();
    },
  };

  const insert = useCallback(
    (key: string, shortcode: string) => {
      if (isEditorLocked(editor) || zoneRef.current?.inert) return;
      endComposing(editor);
      if (!editor.selection) Transforms.select(editor, Editor.end(editor, []));
      editor.insertNode(createEmoticonElement(key, shortcode));
      moveCursor(editor);
    },
    [editor, zoneRef]
  );

  return {
    tab,
    setTab,
    isOpen,
    isOpenInline,
    isSearched,
    anchor,
    keyboard,
    press,
    close,
    shut,
    onTextFocus,
    inlineProps,
    insert,
  };
};

export type EmojiBoardState = ReturnType<typeof useEmojiBoard>;
