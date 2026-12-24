import { mobileOrTablet } from './user-agent';

/**
 * On a touch device, a full-screen view (the image viewer, a drawer) covers
 * the page. Nothing behind it may take or keep the focus while it is open:
 * Android shows the keyboard for any focused text field, and a late focus
 * call on the composer (a reply's, Slate's own after an IME commit) would
 * raise it over the view. Desktop focus behavior is left as it was.
 */

/** Set on the root of a view that holds the focus while it is open. */
export const FOCUS_HOLDER_ATTRIBUTE = 'data-focus-holder';

const TOUCH_QUERY = '(hover: none), (pointer: coarse)';

export const touchFocusUi = (): boolean =>
  mobileOrTablet() || (typeof window !== 'undefined' && !!window.matchMedia?.(TOUCH_QUERY).matches);

const openHolders = (): Element[] =>
  Array.from(document.querySelectorAll(`[${FOCUS_HOLDER_ATTRIBUTE}]`));

/** The open view that should hold the focus instead of `target`, if any. */
export const focusHolderFor = (target: Element): HTMLElement | undefined => {
  if (!touchFocusUi()) return undefined;
  // The view opened last lies on top of the others.
  const holder = openHolders().pop() as HTMLElement | undefined;
  if (!holder || holder.contains(target)) return undefined;
  // Menus and popovers opened from within a view render into the shared
  // portal container; they belong to the view above them.
  if (target.closest('#portalContainer')) return undefined;
  return holder;
};

/** Whether the focus there shows a keyboard. */
export const takesTyping = (target: Element): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target.tagName === 'TEXTAREA' ||
    (target.tagName === 'INPUT' &&
      !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'color'].includes(
        (target as HTMLInputElement).type
      )));

/** Moves the focus into `holder` without showing a keyboard. */
export const holdFocus = (holder: HTMLElement) => {
  if (!holder.hasAttribute('tabindex')) holder.setAttribute('tabindex', '-1');
  holder.focus({ preventScroll: true });
};

/**
 * Makes `element.focus()` do nothing while an open view should hold the
 * focus. Applied to the composer's editable, so that Slate's own focus calls
 * are covered too. `focused` runs after each call that moved the focus there.
 * Returns the undo.
 */
export const guardElementFocus = (element: HTMLElement, focused?: () => void): (() => void) => {
  const own = Object.prototype.hasOwnProperty.call(element, 'focus') ? element.focus : undefined;
  const guarded = function focus(this: HTMLElement, options?: FocusOptions) {
    if (focusHolderFor(element)) return;
    const had = document.activeElement === element;
    HTMLElement.prototype.focus.call(this, options);
    if (!had && document.activeElement === element) focused?.();
  };
  // eslint-disable-next-line no-param-reassign
  element.focus = guarded;
  return () => {
    if (element.focus !== guarded) return;
    if (own) {
      // eslint-disable-next-line no-param-reassign
      element.focus = own;
    } else Reflect.deleteProperty(element, 'focus');
  };
};

let installed = false;

/**
 * Last line: a text field behind an open view that gets the focus anyway
 * (through the selection, or a focus call this file does not cover) gives
 * it back to the view at once.
 */
export const installTouchFocusGuard = () => {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  document.addEventListener(
    'focusin',
    (event) => {
      const target = event.target as Element | null;
      if (!target || !takesTyping(target)) return;
      const holder = focusHolderFor(target);
      if (!holder) return;
      (target as HTMLElement).blur();
      holdFocus(holder);
    },
    true
  );
};
