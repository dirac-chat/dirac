import { useCallback, useRef } from 'react';
import { focusLost } from '../utils/dom';
import { DIALOG_FRAME_ATTRIBUTE, dialogStart, returnPlace } from '../utils/dialogFocus';
import { holdFocus, takesTyping, touchFocusUi } from '../utils/touchFocusGuard';

/**
 * The focus of a sheet or a full-screen view in a narrow window: as it opens
 * and closes, it does what a dialog does in a wide one (`DialogTrap`). On
 * touch it leaves the focus in a text field, so that no keyboard opens or
 * closes, unless the view `covers` it.
 */
export const useSheetFocus = (open: boolean, startAtFrame?: boolean, covers?: boolean) => {
  const beforeRef = useRef<Element | null>(null);
  const frameRef = useRef<HTMLElement | null>(null);
  // What opened it, before a field in it takes the focus: `onOpenAutoFocus`
  // is not called then.
  const wasOpen = useRef(false);
  if (open && !wasOpen.current) beforeRef.current = document.activeElement;
  wasOpen.current = open;

  const onOpenAutoFocus = useCallback(
    (event: Event) => {
      event.preventDefault();
      const frame = event.currentTarget;
      if (!(frame instanceof HTMLElement)) return;
      const before = document.activeElement;
      const touch = touchFocusUi();
      if (touch && !covers && before && takesTyping(before)) return;
      beforeRef.current = before;
      frameRef.current = frame;
      frame.setAttribute(DIALOG_FRAME_ATTRIBUTE, '');
      if (touch) holdFocus(frame);
      else dialogStart(frame, startAtFrame).focus();
    },
    [startAtFrame, covers]
  );

  const onCloseAutoFocus = useCallback((event: Event) => {
    event.preventDefault();
    const { currentTarget } = event;
    const frame = frameRef.current ?? (currentTarget instanceof HTMLElement ? currentTarget : null);
    const before = beforeRef.current;
    frameRef.current = null;
    if (!frame) return;
    if (!touchFocusUi()) returnPlace(frame, before)?.focus();
    // On touch only to what opened it: another place would scroll there, and
    // what was chosen in the sheet can have taken the focus already.
    else if (focusLost() && before?.isConnected && !takesTyping(before)) {
      returnPlace(frame, before)?.focus({ preventScroll: true });
    }
  }, []);

  return { onOpenAutoFocus, onCloseAutoFocus };
};
