import { isKeyHotkey } from 'is-hotkey';
import { KeyboardEventHandler } from 'react';
import { DIALOG_FRAME_ATTRIBUTE } from './dialogFocus';

export interface KeyboardEventLike {
  key: string;
  which: number;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  preventDefault(): void;
}

/** Runs for Tab, unless an input method has it to choose among its words. */
export const onTabPress = (
  evt: KeyboardEventLike & { keyCode?: number; isComposing?: boolean },
  callback: () => void
) => {
  if (evt.isComposing || evt.keyCode === 229) return;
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

type TextField = HTMLInputElement | HTMLTextAreaElement;
const isTextField = (field: unknown): field is TextField =>
  field instanceof HTMLTextAreaElement ||
  (field instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(field.type));

/**
 * What each text field the user has typed into held before: its saved text.
 * It changes only when the app says a save was accepted (`markSaved`), never
 * when a form is merely submitted: a save that is refused (invalid JSON, a
 * failed request) keeps the text unsaved.
 */
const savedText = new WeakMap<Element, string>();
if (typeof document !== 'undefined') {
  document.addEventListener(
    'beforeinput',
    (evt) => {
      const field = evt.target;
      if (isTextField(field) && !savedText.has(field)) savedText.set(field, field.value);
    },
    true
  );
  // An edit with no `beforeinput` before it (autofill): nothing is known to
  // have been saved.
  document.addEventListener(
    'input',
    (evt) => {
      const field = evt.target;
      if (isTextField(field) && !savedText.has(field)) savedText.set(field, '');
    },
    true
  );
}

/**
 * Tells that `field`'s text was saved: for a form whose field stays on the
 * screen after a save the app accepted.
 */
export const markSaved = (field: Element | null | undefined): void => {
  if (isTextField(field)) savedText.set(field, field.value);
};

/** The text field with the focus, when it holds text the user typed and has
 * not saved. */
const typedField = (): TextField | undefined => {
  const field = document.activeElement;
  if (!isTextField(field) || !savedText.has(field)) return undefined;
  return field.value !== '' && field.value !== savedText.get(field) ? field : undefined;
};

/**
 * Whether a key belongs to an input method that composes a word, such as the
 * Enter that confirms it: it is not the field's then. Safari sends that one
 * once the composition has ended, with the composition's key code.
 */
export const belongsToComposing = (evt: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>): boolean =>
  evt.isComposing || evt.keyCode === 229;

/**
 * For a dialog's or a menu's `escapeDeactivates`: Escape closes it, also
 * from one of its text fields, and goes no further (the room behind is not
 * read). It stays open when the Escape belongs to something inside it: an
 * input method's composition, a rich text editor, which cancels an edit or a
 * reply itself, or a text field the user has typed into: one Escape never
 * throws away unsaved text. It leaves the field for the dialog around it, and
 * the next one closes the dialog. A field that closes a list of its own with Escape stops the
 * event, so that it never reaches here. Whether the default was prevented
 * says nothing: a focused button's tooltip prevents it for every Escape.
 */
export const stopPropagation = (evt: KeyboardEvent): boolean => {
  // An Escape that cancels an input method's composition belongs to it.
  if (belongsToComposing(evt)) return false;
  if (document.activeElement?.getAttribute('contenteditable') === 'true') return false;
  const field = typedField();
  if (field) {
    field.closest<HTMLElement>(`[${DIALOG_FRAME_ATTRIBUTE}]`)?.focus();
    return false;
  }

  evt.stopPropagation();
  return true;
};
