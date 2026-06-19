// focus-trap helpers that make a trapped menu coexist with the vaul Drawer.
//
// Background. Menus opened on mobile render their `<Menu>` inside the vaul bottom
// sheet but wrap it in a focus-trap with `clickOutsideDeactivates: true`.
// focus-trap listens on `document` at capture phase and, on any touch whose
// target is outside the *menu element*, either deactivates the trap (when
// `clickOutsideDeactivates` is truthy — no preventDefault) or, failing that,
// calls `e.preventDefault()` (when `allowOutsideClick` is falsy). vaul/radix
// separately closes the drawer on `onPointerDownOutside` (i.e. pointer*down*).
//
// Two bugs came from the naive `clickOutsideDeactivates: true`:
//  1. Touching the drawer's own chrome (drag handle / padding) — inside the
//     visible sheet but outside the menu element — deactivated the trap and
//     closed the menu, and swallowed the touch so vaul's handle-drag never ran.
//  2. Tapping the backdrop closed the drawer AND let the following synthetic
//     click fall through to whatever was underneath (e.g. a timeline image),
//     because the sheet unmounts on pointerdown, before the click.
//
// Fix, by target:
//  - inside the sheet (`[data-vaul-drawer]`): keep the trap passive — don't
//    deactivate, don't preventDefault — so taps reach menu items and vaul's drag.
//  - on the backdrop (`[data-vaul-overlay]`, in a drawer but outside the sheet):
//    don't deactivate, and DO let focus-trap preventDefault (allowOutsideClick
//    false) to cancel the synthetic click → no click-through. radix still closes
//    the drawer via onPointerDownOutside.
//  - desktop / no drawer present: behave exactly as `clickOutsideDeactivates: true`.

const closestMatch = (e: MouseEvent | TouchEvent, selector: string): boolean => {
  const target = e.target as Element | null;
  return !!target?.closest?.(selector);
};

/** Tap landed anywhere within a drawer (the sheet or its backdrop overlay). */
const inDrawerContext = (e: MouseEvent | TouchEvent): boolean =>
  closestMatch(e, '[data-vaul-drawer], [data-vaul-overlay]');

/**
 * focus-trap `clickOutsideDeactivates`: only deactivate (the desktop popout
 * behavior) when NOT inside a drawer. Inside a drawer, dismissal is owned by
 * vaul/radix, so we never deactivate here.
 */
export const drawerAwareClickOutsideDeactivates = (e: MouseEvent | TouchEvent): boolean =>
  !inDrawerContext(e);

/**
 * focus-trap `allowOutsideClick`: inside a drawer, allow ALL taps through
 * untouched (no preventDefault, no deactivate) — dismissal is owned by the
 * drawer (overlay click / drag / back gesture). Because nothing closes the
 * drawer on pointerdown, the overlay survives until the click, so the backdrop
 * click dismisses without falling through to the timeline underneath. On desktop
 * this is unreached (clickOutsideDeactivates already returns true there).
 */
export const drawerAwareAllowOutsideClick = (e: MouseEvent | TouchEvent): boolean =>
  inDrawerContext(e);
