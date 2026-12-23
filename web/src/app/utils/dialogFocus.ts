import { inLeftRoom } from '../state/leftRoom';
import { touchFocusUi } from './touchFocusGuard';

/**
 * Where the focus goes when a dialog opens and when it closes. A dialog takes
 * the focus as it opens, so that no key typed over it reaches the room behind
 * it, and gives it back to where the user was typing when it closes.
 */

/** Set on the frame of an open dialog. */
export const DIALOG_FRAME_ATTRIBUTE = 'data-dialog-frame';

/**
 * Marks what the dialog around it starts at, before any text field: its main
 * answer. Only for an answer that is harmless: one that can be taken back, or
 * that changes nothing for others. Never in a dialog that opens by itself,
 * where a key typed for something else would give the answer.
 */
export const DIALOG_START = { 'data-dialog-start': '' } as const;

const TEXT_FIELDS =
  'textarea, input:not([type]), input[type="text"], input[type="search"], input[type="email"], input[type="url"], input[type="tel"], input[type="password"], input[type="number"]';

const CONTROLS = 'button, a[href], input, select, img, [role="button"], [role="link"]';

const editable = (element: Element): boolean =>
  element instanceof HTMLElement &&
  // The attribute too: a field that is gone from the page is not editable now.
  (element.isContentEditable || element.matches(`[contenteditable="true"], ${TEXT_FIELDS}`));

/** Whether the element can take the focus now: it is shown, and in use. */
const usable = (element: HTMLElement): boolean =>
  element.isConnected &&
  element.getClientRects().length > 0 &&
  !element.closest('[inert]') &&
  !element.matches(':disabled');

/**
 * What takes the focus in a dialog that opens: a field that took it already,
 * the answer marked with `DIALOG_START`, the first text field to fill in, or
 * the frame itself, where a key pressed by habit does nothing. On touch only
 * the frame, or a field that took it itself: a field would raise the keyboard.
 */
export const dialogStart = (frame: HTMLElement, onlyFrame = false): HTMLElement => {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== frame && frame.contains(active)) return active;
  if (onlyFrame || touchFocusUi()) return frame;
  const first = (selector: string) =>
    Array.from(frame.querySelectorAll<HTMLElement>(selector)).find(usable);
  return (
    first('[data-dialog-start]') ??
    Array.from(frame.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(TEXT_FIELDS)).find(
      (field) => usable(field) && !field.readOnly
    ) ??
    frame
  );
};

/** The open dialogs' frames, the one on top last. */
const frames: HTMLElement[] = [];

/** Notes that a dialog is open; the function returned, that it closed. */
export const dialogOpened = (frame: HTMLElement): (() => void) => {
  frames.push(frame);
  return () => {
    const index = frames.lastIndexOf(frame);
    if (index !== -1) frames.splice(index, 1);
  };
};

/**
 * Where the user typed or moved with the keyboard lately, the last place at
 * the end. What only a mouse press focused does not count: a dialog opened
 * from a button's menu leads back to the message box, not to the button.
 */
let places: HTMLElement[] = [];
const PLACES = 12;
if (typeof document !== 'undefined') {
  document.addEventListener(
    'focusin',
    ({ target }) => {
      if (!(target instanceof HTMLElement)) return;
      if (!editable(target) && !target.matches(':focus-visible')) return;
      places = places.filter((place) => place !== target && place.isConnected);
      places.push(target);
      if (places.length > PLACES) places.shift();
    },
    true
  );
}

/**
 * What gets the focus when the dialog `closing` closes: what had it when the
 * dialog opened (`before`). When that is gone, as the item of a menu that
 * closed is, it is the last place in use, in the dialog below or in the page:
 * usually the message box. Undefined where there is none, on touch where it
 * would raise the keyboard, and where the user was writing in a room that is
 * left or gone: what is typed next is for the room chosen (`leftRoom.ts`), not
 * for a field used earlier.
 */
export const returnPlace = (
  closing: HTMLElement | null,
  before: Element | null
): HTMLElement | undefined => {
  const free = (element: HTMLElement) => !closing?.contains(element) && usable(element);
  let place: HTMLElement | undefined;
  // What a mouse press only passed through, as a message's row, is no place.
  const used =
    before instanceof HTMLElement &&
    (editable(before) || places.includes(before) || before.matches(CONTROLS));
  if (used && free(before)) place = before;
  else {
    const below = frames.filter((frame) => frame !== closing && frame.isConnected).pop();
    if (!below && before && editable(before)) return undefined;
    const lately = places.filter((one) => one.isConnected && !closing?.contains(one));
    if (!below && lately.length > 0 && inLeftRoom(lately[lately.length - 1])) return undefined;
    const last = lately.filter((one) => free(one) && (!below || below.contains(one))).pop();
    place = last ?? below;
  }
  if (place && editable(place) && touchFocusUi()) return undefined;
  return place;
};
