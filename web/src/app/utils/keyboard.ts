import { isKeyHotkey } from 'is-hotkey';
import { KeyboardEventHandler } from 'react';

export interface KeyboardEventLike {
  key: string;
  which: number;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  preventDefault(): void;
}

export const onTabPress = (evt: KeyboardEventLike, callback: () => void) => {
  if (isKeyHotkey('tab', evt)) {
    evt.preventDefault();
    callback();
  }
};

export const preventScrollWithArrowKey: KeyboardEventHandler = (evt) => {
  if (isKeyHotkey(['arrowup', 'arrowright', 'arrowdown', 'arrowleft'], evt)) {
    evt.preventDefault();
  }
};

export const onEnterOrSpace =
  <T>(callback: (evt: T) => void) =>
  (evt: KeyboardEventLike) => {
    if (isKeyHotkey('enter', evt) || isKeyHotkey('space', evt)) {
      evt.preventDefault();
      callback(evt as T);
    }
  };

/**
 * For a dialog's or a menu's `escapeDeactivates`: Escape closes it, also
 * from one of its text fields, and goes no further (the room behind is not
 * read). It stays open when the Escape was already taken inside it: a field
 * that closed its own suggestion list (and prevented the default), an input
 * method's composition, or a rich text editor, which cancels an edit or a
 * reply itself.
 */
export const stopPropagation = (evt: KeyboardEvent): boolean => {
  if (evt.defaultPrevented) return false;
  // An Escape that cancels an input method's composition belongs to it (some
  // browsers send it with the composition's key code once it has ended).
  if (evt.isComposing || evt.keyCode === 229) return false;
  if (document.activeElement?.getAttribute('contenteditable') === 'true') return false;

  evt.stopPropagation();
  return true;
};
