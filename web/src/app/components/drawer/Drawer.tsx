import React, { ReactNode, createContext, useCallback, useContext, useId } from 'react';
import { Drawer as Vaul } from 'vaul';
import { color, toRem } from 'folds';

import * as css from './Drawer.css';
import { useSheetFocus } from '../../hooks/useSheetFocus';
import { useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { useAndroidSafeAreaBackground } from '../../hooks/useAndroidSafeAreaBackground';
import { isPhoneTouchScreen } from '../../hooks/useScreenSize';

const DrawerContext = createContext(false);
export const useInDrawer = () => useContext(DrawerContext);

/**
 * How wide a sheet gets, in px at the default text size: on a wider window it
 * stands in the middle, so that a row's label and its icon stay together.
 */
const SHEET_WIDTH = 640;

type DrawerProps = {
  open: boolean;
  children: ReactNode;
  requestClose?: () => void;
  /**
   * Scope used for the Android hardware back-button history integration.
   * Allows nested drawers (e.g. a menu opened from another menu) to each
   * own their own history token.
   */
  scope?: string;
  /**
   * Accessible label for the underlying Radix dialog title. Visually hidden.
   */
  label?: string;
  /** The ID of what in it names it further, after the label: whose profile it is. */
  nameId?: string;
  /**
   * How wide the sheet gets, on phones too. Without it a sheet spans a phone's
   * screen and is at most `SHEET_WIDTH` wide elsewhere.
   */
  maxWidth?: number;
  /** Spans every window: for what fills the width, as the emoji board does. */
  wide?: boolean;
  /** See `DialogTrap`. */
  startAtFrame?: boolean;
  /** Whether its content begins at the sheet's upper edge, with the handle lying over it. */
  toTheTop?: boolean;
};

/**
 * Discord-style bottom-sheet drawer built on top of `vaul`.
 *
 * Exposes the same public surface the old `MobileActionMenu` modal had
 * (`open`, `requestClose`, children) so it can be dropped into the central
 * `PopOut` adapter and the few direct call sites without further changes.
 *
 * vaul handles the drag / velocity dismiss, backdrop tap and escape gestures
 * natively, so the OPEN_GUARD / DISMISS_LINGER band-aids the modal needed are
 * no longer required. Dismissal of any kind funnels through `requestClose`.
 */
export function Drawer({
  open,
  children,
  requestClose,
  scope = 'drawer',
  label = 'Menu',
  nameId,
  maxWidth,
  wide = false,
  startAtFrame,
  toTheTop = false,
}: DrawerProps) {
  const labelId = useId();
  const focus = useSheetFocus(open, startAtFrame);
  const close = useCallback(() => {
    requestClose?.();
  }, [requestClose]);

  // Android hardware back button: closing pops the history token we push on
  // open, mirroring how MobileActionMenu wired this.
  useModalHistoryClose(scope, close, open);

  // Blend the Android bottom safe-area inset with the drawer surface while it
  // is open, so the gesture bar area matches the sheet rather than the page.
  // Not where the page shows on both sides of the sheet.
  const spans = wide || isPhoneTouchScreen();
  const widest = maxWidth ?? (spans ? undefined : SHEET_WIDTH);
  useAndroidSafeAreaBackground(
    open && spans ? color.Surface.Container : color.Background.Container
  );

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next) close();
    },
    [close]
  );

  // vaul captures the pointer on every content pointer-down (via
  // setPointerCapture) for its drag gesture. On Android that capture stops
  // inputs / contenteditable from taking focus, so the soft keyboard never
  // opens and the field is dead — while buttons still work because they fire
  // on click/pointer-up. When a press starts on an editable control, keep the
  // event from bubbling to vaul's drag handler so focus lands normally. The
  // field itself (the event target) has already seen the event by the time it
  // bubbles here, and presses on non-editable areas still drag the sheet.
  const handleBodyPointerDown = useCallback((evt: React.PointerEvent) => {
    const target = evt.target as HTMLElement | null;
    if (target?.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]')) {
      evt.stopPropagation();
    }
  }, []);

  return (
    <Vaul.Root
      open={open}
      onOpenChange={handleOpenChange}
      shouldScaleBackground={false}
      // vaul's repositionInputs writes an explicit pixel height onto the sheet
      // once an input is focused (to fit it above the keyboard) and caches the
      // pre-keyboard height as "initial". That locks the sheet's height, so
      // content added afterward (e.g. the editor's formatting toolbar) can't
      // grow it and overflows into a scroll area instead. Disable it and let
      // our CSS (bottom:0 + content height + maxHeight) size the sheet; the
      // soft keyboard is handled by the platform.
      repositionInputs={false}
    >
      {/* No `handleOnly`: the whole sheet is draggable. handleOnly made vaul
          capture the pointer on the handle, but the handle has no onPointerUp
          (vaul delegates release to Content), so a drag via the handle never
          ran onRelease/resetDrawer — the upward-drag transform stuck and the
          handle was left translated off-screen until remount. Whole-sheet drag
          routes release through Content correctly. Taps (<10px move) don't drag,
          so menu items still work; focus-trap (not vaul) owned dismissal anyway. */}
      <Vaul.Portal>
        <Vaul.Overlay
          className={css.DrawerOverlay}
          // Dismiss on the overlay's own click (fires after the finger lifts,
          // targeted at the overlay) so it can never fall through to an element
          // underneath. focus-trap is kept passive in the drawer, so nothing
          // unmounts on pointerdown to cause click-through.
          onClick={() => requestClose?.()}
        />
        <Vaul.Content
          className={css.DrawerContent}
          style={widest ? { maxWidth: toRem(widest), marginInline: 'auto' } : undefined}
          aria-describedby={undefined}
          {...(nameId && { 'aria-labelledby': `${labelId} ${nameId}` })}
          onOpenAutoFocus={focus.onOpenAutoFocus}
          onCloseAutoFocus={focus.onCloseAutoFocus}
          // Radix dismisses a drawer on any pointer-down outside its content.
          // Child drawers (e.g. the emoji board opened from the edit drawer)
          // portal to <body> as siblings, so interacting with one counts as
          // "outside" the parent and would dismiss it — there was no way back.
          // Neutralize Radix's outside-dismiss entirely; dismissal still flows
          // through the overlay tap, drag-to-close and the Android back button.
          // A child drawer now stacks on top and closing it reveals the parent.
          onPointerDownOutside={(e) => e.preventDefault()}
        >
          {/* preventCycle: with no snap points a handle tap is a no-op rather
              than triggering vaul's snap-cycle path. */}
          <Vaul.Handle
            preventCycle
            className={toTheTop ? css.DrawerHandleOver : css.DrawerHandle}
          />
          <Vaul.Title
            style={{
              position: 'absolute',
              width: 1,
              height: 1,
              overflow: 'hidden',
              clip: 'rect(0 0 0 0)',
            }}
          >
            <span id={labelId}>{label}</span>
          </Vaul.Title>
          <div
            className={toTheTop ? css.DrawerBodyToTheTop : css.DrawerBody}
            onPointerDown={handleBodyPointerDown}
          >
            <DrawerContext.Provider value>{children}</DrawerContext.Provider>
          </div>
        </Vaul.Content>
      </Vaul.Portal>
    </Vaul.Root>
  );
}
