import { RefObject, useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { Editor, Transforms } from 'slate';
import { ReactEditor } from 'slate-react';
import { endComposing } from '../../../components/editor';
import { useKeyDown } from '../../../hooks/useKeyDown';
import { useSteady } from '../../../hooks/useSteady';
import { editableActiveElement, sheetOpen } from '../../../utils/dom';
import { pageCovered } from '../../../utils/pageCover';
import { mobileOrTablet } from '../../../utils/user-agent';
import { goesToBox, isPasteKey, letterOf } from './keysToBox';

/** Whether anything lies over the page, a tooltip as well. */
const isCovered = (): boolean =>
  !!document.getElementById('portalContainer')?.hasChildNodes() || sheetOpen() || pageCovered();

type TypingOptions = {
  /** Names the account and its room. */
  room: string;
  editor: Editor;
  viewRef: RefObject<HTMLElement | null>;
  /** The message box; empty where there is none. */
  boxRef: RefObject<HTMLElement | null>;
  /** Whether the messages are on screen. */
  arePainted: () => boolean;
  /** The box holds an edit that nobody asked for, which `putOff` has wait again. */
  isEditUnasked: boolean;
  putOff: () => void;
};

/**
 * Brings what is typed while nothing has the focus into the message box. The
 * result does so with letters that were typed before the room was there, and
 * says whether the box takes the focus for them.
 */
export const useTyping = ({
  room,
  editor,
  viewRef,
  boxRef,
  arePainted,
  isEditUnasked,
  putOff,
}: TypingOptions): ((text: string) => boolean) => {
  /** Letters were put into the box, but it did not get the focus: a space goes on with them. */
  const isGoingOn = useRef(false);
  useLayoutEffect(() => {
    isGoingOn.current = false;
  }, [room]);

  /** Has the box hold what is written new. */
  const makeRoom = () => {
    if (isEditUnasked) flushSync(putOff);
    // One that the timeline has just opened did not come into the box yet.
    else putOff();
  };

  useKeyDown(window, (evt) => {
    if (!boxRef.current || viewRef.current?.inert) return;
    if (editableActiveElement()) {
      isGoingOn.current = false;
      return;
    }
    const isSpace = evt.key === ' ' && isGoingOn.current;
    const isPaste = isPasteKey(evt) && arePainted();
    if (!isSpace && !isPaste && !goesToBox(evt)) return;
    if (isCovered()) return;
    // A key that no keyboard sent writes nothing, here as anywhere.
    const letter = isPaste || !evt.isTrusted ? undefined : letterOf(evt);
    if (letter && evt.defaultPrevented) return;

    isGoingOn.current = false;
    if (letter || isPaste) makeRoom();
    ReactEditor.focus(editor);
    if (!letter) return;
    // Not left to the browser: it may go on with the key before the box has the
    // focus, and the letter would be lost.
    evt.preventDefault();
    if (!editor.selection) Transforms.select(editor, Editor.end(editor, []));
    editor.insertText(letter);
  });

  return useSteady((text) => {
    if (!boxRef.current) return false;
    makeRoom();
    endComposing(editor);
    Transforms.select(editor, Editor.end(editor, []));
    text.split('\n').forEach((line, at) => {
      if (at > 0) editor.insertBreak();
      if (line) editor.insertText(line);
    });
    // The focus would bring up the keyboard there.
    isGoingOn.current = mobileOrTablet();
    if (isGoingOn.current) return false;
    ReactEditor.focus(editor);
    return true;
  });
};
