import { inLeftRoom } from '../state/leftRoom';
import { touchFocusUi } from './touchFocusGuard';
import { typingRest, whenTypingRests } from './typingRest';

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
 * where a key typed for something else would give the answer. While the user
 * writes in a field it does not count (`typing`).
 */
export const DIALOG_START = { 'data-dialog-start': '' } as const;

const TEXT_FIELDS =
  'textarea, input:not([type]), input[type="text"], input[type="search"], input[type="email"], input[type="url"], input[type="tel"], input[type="password"], input[type="number"]';

/** The frames that took the focus from something in them, as Escape leaves a field for one. */
const leftFor = new WeakSet<Element>();

const CONTROLS = 'button, a[href], input, select, img, [role="button"], [role="link"]';

const editable = (element: Element): boolean =>
  element instanceof HTMLElement &&
  // The attribute too: a field that is gone from the page is not editable now.
  (element.isContentEditable || element.matches(`[contenteditable="true"], ${TEXT_FIELDS}`));

/** Whether the element can take the focus now: it is shown, and in use. */
const usable = (element: HTMLElement): boolean =>
  element.isConnected &&
  element.getClientRects().length > 0 &&
  // The buttons of a message stay in the page while they are not shown.
  getComputedStyle(element).visibility !== 'hidden' &&
  !element.closest('[inert]') &&
  !element.matches(':disabled');

/** The field the user wrote in, if that is the last thing they did. */
let lastWrote: Element | undefined;
/** Fields that a press on a control took the focus from, by the control. */
const pressedFrom = new WeakMap<Element, HTMLElement>();
let pressed = false;

const MODIFIERS = ['Shift', 'Control', 'Alt', 'AltGraph', 'Meta'];
if (typeof document !== 'undefined') {
  const did = (field?: Element) => {
    lastWrote = field;
  };
  document.addEventListener(
    'keydown',
    (event) => {
      if (MODIFIERS.includes(event.key)) return;
      const shortcut =
        (event.ctrlKey || event.metaKey || event.altKey) && !event.getModifierState('AltGraph');
      const active = document.activeElement;
      const writes = !shortcut && event.key !== 'Enter' && !!active && editable(active);
      did(writes ? active : undefined);
    },
    true
  );
  document.addEventListener(
    'mousedown',
    ({ target }) => {
      pressed = true;
      // The browser moves the focus before anything else happens.
      window.setTimeout(() => {
        pressed = false;
      });
      const field =
        target instanceof Element ? target.closest('[contenteditable], input, textarea') : null;
      did(field && editable(field) ? field : undefined);
    },
    true
  );
  // Both open a dialog, as for the size of a picture.
  document.addEventListener('paste', () => did(), true);
  document.addEventListener('drop', () => did(), true);
}

/** Whether the user is writing in a field: a dialog that opens now was not asked for. */
const typing = (): boolean => !!lastWrote && lastWrote === document.activeElement;

/**
 * What takes the focus in a dialog that opens: a field that took it already,
 * the answer marked with `DIALOG_START`, the first text field to fill in, or
 * the frame itself, where a key pressed by habit does nothing. On touch only
 * the frame, or a field that took it itself: a field would raise the keyboard.
 * Only the frame too while the user is writing: the dialog opened by itself.
 * It is asked a moment after the dialog opened, on a slow device a long one:
 * who has left the field with Escape by then is not put back into it.
 */
export const dialogStart = (frame: HTMLElement, onlyFrame = false): HTMLElement => {
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    frame.contains(active) &&
    (active !== frame || leftFor.has(frame))
  )
    return active;
  if (onlyFrame || touchFocusUi() || typing()) return frame;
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

/** How long a pause in what is written has to be for a dialog to take the focus. */
const PAUSE_MS = 1000;

/** Whether the user writes in a field right now, a letter only a moment ago. */
export const inTheMiddleOfWriting = (): boolean => typing() && typingRest() < PAUSE_MS;

/**
 * For a dialog that opens by itself and cannot wait: leaves the focus in the
 * field the user writes in, so that nothing typed as it opens is lost. Calls
 * `end` when the dialog is to take it: once they pause, press something or want
 * to leave with Escape. The function returned stops that.
 */
export const letWritingGoOn = (end: () => void): (() => void) => {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.isComposing) return;
    // For the dialog, not for the field.
    event.preventDefault();
    event.stopImmediatePropagation();
    end();
  };
  const giveUp = whenTypingRests(PAUSE_MS, end);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('pointerdown', end, true);
  window.addEventListener('focusout', end, true);
  return () => {
    giveUp();
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('pointerdown', end, true);
    window.removeEventListener('focusout', end, true);
  };
};

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), [tabindex="0"]';

/** What can take the focus in the first of these elements that has something. */
export const placeIn = (trail: Element[]): HTMLElement | undefined => {
  for (let index = 0; index < trail.length; index += 1) {
    const near = trail[index];
    const found = near.matches(FOCUSABLE) ? near : near.querySelector(FOCUSABLE);
    if (near !== document.body && found instanceof HTMLElement && usable(found)) return found;
  }
  return undefined;
};

/** An element and what it is in, from the inside out. */
export const trailOf = (element: Element | null): Element[] => {
  const trail: Element[] = [];
  for (let at = element; at && trail.length < 6; at = at.parentElement) trail.push(at);
  return trail;
};

/** What a menu that closed gives the focus back to, until it has. */
let owed: Element[] | undefined;

/**
 * Notes that a menu worked with keys closed, and gives the focus back to the
 * first of `trail` that can take it, in a moment: a dialog the menu opened can
 * come before that. The function returned says that it has.
 */
export const owesFocus = (trail: Element[]): (() => void) => {
  owed = trail;
  return () => {
    if (owed === trail) owed = undefined;
  };
};

/** What a menu that closed is about to give the focus back to. */
export const owedPlace = (): HTMLElement | undefined =>
  owed && document.activeElement === document.body ? placeIn(owed) : undefined;

/** What has the focus as a dialog opens, or is about to get it back from a menu. */
export const focusedBefore = (): Element | null => owedPlace() ?? document.activeElement;

/** The open dialogs' frames, the one on top last. */
const frames: HTMLElement[] = [];

/**
 * Where the user typed or moved with the keyboard lately, the last place at
 * the end. What only a mouse press focused does not count: a dialog opened
 * from a button's menu leads back to the message box, not to the button.
 */
let places: HTMLElement[] = [];
const PLACES = 12;

/** The fields the user was writing in as a dialog opened, by its frame. */
const writtenIn = new WeakMap<Element, HTMLElement[]>();
/** What the user had come to with the keyboard as a dialog opened, by its frame. */
const cameFrom = new WeakMap<Element, Element>();

/**
 * Notes that `before` had the focus when the dialog opened: a field, or
 * something in another dialog, which can close with it.
 */
export const openedFrom = (frame: HTMLElement, before: Element | null): void => {
  if (
    before instanceof HTMLElement &&
    ((owed && before === placeIn(owed)) || places.includes(before))
  )
    cameFrom.set(frame, before);
  const around = before?.closest(`[${DIALOG_FRAME_ATTRIBUTE}]`);
  writtenIn.set(frame, [
    ...(before instanceof HTMLElement && editable(before) ? [before] : []),
    ...((around && around !== frame && writtenIn.get(around)) || []),
  ]);
};

/** The field the user was writing in when the dialog opened, if it can take the focus. */
const writingPlace = (frame: HTMLElement | null): HTMLElement | undefined =>
  frame ? writtenIn.get(frame)?.find(usable) : undefined;

/** Notes that a dialog is open; the function returned, that it closed. */
export const dialogOpened = (frame: HTMLElement, before: Element | null): (() => void) => {
  frames.push(frame);
  openedFrom(frame, before);
  return () => {
    const index = frames.lastIndexOf(frame);
    if (index !== -1) frames.splice(index, 1);
  };
};

if (typeof document !== 'undefined') {
  document.addEventListener(
    'focusin',
    ({ target, relatedTarget }) => {
      if (!(target instanceof HTMLElement)) return;
      if (
        target.hasAttribute(DIALOG_FRAME_ATTRIBUTE) &&
        relatedTarget instanceof Node &&
        target.contains(relatedTarget)
      )
        leftFor.add(target);
      if (pressed) {
        if (relatedTarget instanceof HTMLElement && editable(relatedTarget))
          pressedFrom.set(target, relatedTarget);
        else pressedFrom.delete(target);
      }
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
 * dialog opened (`before`), or, for who came there with the keyboard, what that
 * is in. When that is gone, as the item of a menu that closed is, it is the last
 * place in use, in the dialog below or in the page: usually the message box. A
 * button or link that was only pressed gives way to the field it took the focus
 * from. On touch a field gets it only when the user was writing in it as the
 * dialog opened: another would raise the keyboard.
 * Undefined where there is none, and where the user was writing in a room that is
 * left or gone: what is typed next is for the room chosen (`leftRoom.ts`), not
 * for a field used earlier.
 */
export const returnPlace = (
  closing: HTMLElement | null,
  before: Element | null
): HTMLElement | undefined => {
  const free = (element: HTMLElement) => !closing?.contains(element) && usable(element);
  let place: HTMLElement | undefined;
  const byKeys = !!closing && !!before && cameFrom.get(closing) === before;
  // What a mouse press only passed through, as a message's row, is no place.
  const used =
    before instanceof HTMLElement &&
    (byKeys || editable(before) || places.includes(before) || before.matches(CONTROLS));
  const field =
    used && !touchFocusUi() && !before.matches('img') ? pressedFrom.get(before) : undefined;
  // The buttons of a message are not shown any more once the focus has left it.
  const near =
    byKeys && before.isConnected && !editable(before)
      ? trailOf(before).find((one) => one instanceof HTMLElement && one.tabIndex >= 0 && free(one))
      : undefined;
  if (field && !byKeys && !places.includes(before as HTMLElement) && free(field)) place = field;
  else if (used && free(before)) place = before;
  else if (near instanceof HTMLElement) place = near;
  else {
    const below = frames.filter((frame) => frame !== closing && frame.isConnected).pop();
    if (!below && before && editable(before)) return undefined;
    const lately = places.filter((one) => one.isConnected && !closing?.contains(one));
    if (!below && lately.length > 0 && inLeftRoom(lately[lately.length - 1])) return undefined;
    const last = lately.filter((one) => free(one) && (!below || below.contains(one))).pop();
    place = last ?? below;
  }
  if (place && editable(place) && touchFocusUi()) return writingPlace(closing);
  return place;
};
