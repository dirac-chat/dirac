import { matchPath } from 'react-router-dom';
import type { Location } from 'react-router-dom';
import { SPACE_ROOM_PATH } from '../pages/paths';
import { editableActiveElement, overlayOpen } from '../utils/dom';
import { mobileOrTablet } from '../utils/user-agent';

/**
 * A room stays on screen from the moment the user chose another one until that
 * one is drawn: the router draws a new address in the background, and where a
 * room opens can have to be looked up first. All that time the room that is
 * left takes nothing more: what is typed, pasted, dropped or sent is not meant
 * for it. Letters typed meanwhile go to the message box of the room chosen.
 */

/** A room's view on screen. */
export type RoomOnScreen = {
  account: string;
  roomId: string;
  /** The address the view was drawn for: its key, which one that was typed lacks, and its path. */
  locationKey: string;
  path: string;
  element: HTMLElement;
  /** Whether an address names this room. */
  isNamedBy: (roomIdOrAlias: string) => boolean;
  /**
   * Puts letters typed before the view was there into its message box. Says
   * whether the box takes the focus, and with it what is typed next.
   */
  type: (text: string) => boolean;
};

/** A room chosen whose address is not known yet. */
type Choice = { account: string; roomId?: string; from: Set<RoomOnScreen> };

type AddressSource = {
  basename: string | undefined;
  state: { location: Location; navigation: { location?: Location } };
  subscribe: (listener: () => void) => () => void;
};

const onScreen = new Set<RoomOnScreen>();
let choice: Choice | undefined;
let source: AddressSource | undefined;

/** What was typed since a room was left, until a message box takes it. */
let typed = '';
/** The view that took what was typed, until its message box has the focus. */
let taker: RoomOnScreen | undefined;
/** What had the focus in the room that is left. */
let focused: HTMLElement | undefined;

const isLeft = (view: RoomOnScreen): boolean => {
  if (choice?.from.has(view)) {
    if (choice.account !== view.account) return true;
    if (choice.roomId !== undefined && choice.roomId !== view.roomId) return true;
  }
  const next = source?.state.navigation.location ?? source?.state.location;
  if (!next) return false;
  const base = source?.basename?.replace(/\/+$/, '') ?? '';
  const path = next.pathname.startsWith(base) ? next.pathname.slice(base.length) : next.pathname;
  // Drawn for the address there is: never left.
  if (next.key === view.locationKey && path === view.path) return false;
  // Every address of a room has this form, in Home too.
  const named = matchPath(SPACE_ROOM_PATH, path)?.params.roomIdOrAlias;
  if (named === undefined) return true;
  try {
    return !view.isNamedBy(decodeURIComponent(named));
  } catch {
    return true;
  }
};

/** Whether the element is in the view of a room that is left. */
export const inLeftRoom = (element: Element): boolean =>
  Array.from(onScreen).some((view) => view.element.inert && view.element.contains(element));

const isFileDrag = (evt: DragEvent) => !!evt.dataTransfer?.types.includes('Files');
/** A file let go over the room that is left goes nowhere; the browser would open it. */
const onDrag = (evt: DragEvent) => {
  if (isFileDrag(evt)) evt.preventDefault();
};

const onKeyDown = (evt: KeyboardEvent) => {
  // Typed into another field, or for what is open above the page.
  if (editableActiveElement() || overlayOpen()) {
    // eslint-disable-next-line no-use-before-define
    if (taker) stopTyping();
    return;
  }
  const shortcut = (evt.ctrlKey || evt.metaKey || evt.altKey) && !evt.getModifierState('AltGraph');
  if (shortcut || evt.isComposing) return;
  let next = typed;
  if (evt.key === 'Enter') next = typed && `${typed}\n`;
  else if (evt.key === 'Backspace') next = Array.from(typed).slice(0, -1).join('');
  // A space first is a press of what has the focus, not a letter.
  else if (Array.from(evt.key).length === 1 && (typed || taker || evt.key !== ' '))
    next = typed + evt.key;
  // Enter sends nothing, and does not press the row chosen a second time.
  if (next === typed && !(taker && evt.key === 'Enter')) return;
  evt.preventDefault();
  evt.stopImmediatePropagation();
  typed = next;
  if (taker) {
    const text = typed;
    typed = '';
    taker.type(text);
  }
};

let listening = false;
const listen = () => {
  if (listening) return;
  listening = true;
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('dragover', onDrag);
  window.addEventListener('drop', onDrag);
};
function stopTyping() {
  typed = '';
  taker = undefined;
  if (!listening) return;
  listening = false;
  window.removeEventListener('keydown', onKeyDown, true);
  window.removeEventListener('dragover', onDrag);
  window.removeEventListener('drop', onDrag);
}

/** What waits until it is known that the room it is in is not left after all. */
const staying = new Set<{ element: Element; act: () => void }>();

const update = () => {
  onScreen.forEach((view) => {
    const left = isLeft(view);
    if (view.element.inert === left) return;
    if (left) {
      const { activeElement } = document;
      // At once: the browser itself takes the focus away only a moment later.
      if (activeElement instanceof HTMLElement && view.element.contains(activeElement)) {
        activeElement.blur();
        focused = activeElement;
      }
      taker = undefined;
      listen();
    }
    // eslint-disable-next-line no-param-reassign
    view.element.inert = left;
    // Not left after all. On a phone that would open its keyboard again.
    if (!left && focused && document.activeElement === document.body && !mobileOrTablet()) {
      focused.focus({ preventScroll: true });
    }
    if (!left) focused = undefined;
  });
  // Not at once: the user can be about to choose yet another room.
  if (staying.size > 0) {
    setTimeout(() =>
      staying.forEach((one) => {
        if (inLeftRoom(one.element) || !staying.delete(one)) return;
        // Its room can have gone from the page before it is forgotten.
        if (one.element.isConnected) one.act();
      })
    );
  }
  // The room was not left after all: what was typed for another goes nowhere.
  if (listening && !taker && onScreen.size > 0 && !Array.from(onScreen).some(isLeft)) stopTyping();
};

/**
 * For what a room does by itself with its address, which would take the user
 * back from the room they chose: at once, or, while the room is left, only once
 * it stays after all. The result forgets it, as the room goes.
 */
export const onceStaying = (element: Element | null, act: () => void): (() => void) => {
  if (!element || !inLeftRoom(element)) {
    act();
    return () => undefined;
  }
  const mine = { element, act };
  staying.add(mine);
  return () => {
    staying.delete(mine);
  };
};

/** Follows the address the router is on, or on its way to. */
export const followAddress = (router: AddressSource): void => {
  source = router;
  router.subscribe(update);
};

/** Forgets the choice whose address is still looked up: another one was made. */
export const forgetChoice = (): void => {
  if (!choice) return;
  choice = undefined;
  update();
};

/**
 * Says that a room was chosen, or another account (without a room), while the
 * address it opens at is still looked up. The result says that it is known,
 * or that nothing came of it.
 */
export const chooseRoom = (account: string, roomId?: string): (() => void) => {
  const mine: Choice = { account, roomId, from: new Set(onScreen) };
  choice = mine;
  update();
  // A moment later: the router takes one to be on its way to the address.
  return () => {
    setTimeout(() => {
      if (choice === mine) forgetChoice();
    });
  };
};

/** A room's view is on screen, until the result is called. */
export const showRoom = (view: RoomOnScreen): (() => void) => {
  onScreen.add(view);
  if (listening && !isLeft(view)) {
    const text = typed.replace(/\n+$/, '');
    typed = '';
    if (text && view.type(text)) taker = view;
    else stopTyping();
  }
  update();
  return () => {
    onScreen.delete(view);
    if (taker === view) taker = undefined;
    focused = undefined;
    // eslint-disable-next-line no-param-reassign
    view.element.inert = false;
    // Another page took the room's place, with no message box to type into.
    queueMicrotask(() => {
      if (onScreen.size === 0) stopTyping();
    });
  };
};
