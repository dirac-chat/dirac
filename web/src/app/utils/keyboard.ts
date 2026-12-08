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

const TEXT_INPUT_TYPES = new Set([
  '',
  'text',
  'search',
  'email',
  'url',
  'tel',
  'password',
  'number',
]);

/** Text fields the user has typed into, as long as they exist. */
const typedInto = new WeakSet<Element>();
if (typeof document !== 'undefined') {
  document.addEventListener(
    'input',
    (evt) => {
      const field = evt.target;
      if (
        field instanceof HTMLTextAreaElement ||
        (field instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(field.type))
      )
        typedInto.add(field);
    },
    true
  );
  // Submitted, its text is no longer unsaved.
  document.addEventListener(
    'submit',
    (evt) => {
      if (!(evt.target instanceof HTMLFormElement)) return;
      Array.from(evt.target.elements).forEach((field) => typedInto.delete(field));
    },
    true
  );
}

/** Whether the focus is in a text field that holds what the user typed. */
const inTypedField = (): boolean => {
  const field = document.activeElement;
  return !!field && typedInto.has(field);
};

/**
 * For a dialog's or a menu's `escapeDeactivates`: Escape closes it, also
 * from one of its text fields, and goes no further (the room behind is not
 * read). It stays open when the Escape belongs to something inside it: an
 * input method's composition, a rich text editor, which cancels an edit or a
 * reply itself, or a text field the user has typed into: an Escape never
 * throws away unsaved text (it may only clear a selection or a list there). A field that closes a list of its own with Escape stops the
 * event, so that it never reaches here. Whether the default was prevented
 * says nothing: a focused button's tooltip prevents it for every Escape.
 */
export const stopPropagation = (evt: KeyboardEvent): boolean => {
  // An Escape that cancels an input method's composition belongs to it (some
  // browsers send it with the composition's key code once it has ended).
  if (evt.isComposing || evt.keyCode === 229) return false;
  if (document.activeElement?.getAttribute('contenteditable') === 'true') return false;
  if (inTypedField()) return false;

  evt.stopPropagation();
  return true;
};
