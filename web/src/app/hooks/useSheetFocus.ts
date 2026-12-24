import { useCallback, useRef } from 'react';
import {
  DIALOG_FRAME_ATTRIBUTE,
  dialogStart,
  focusedBefore,
  openedFrom,
  returnPlace,
} from '../utils/dialogFocus';
import { touchFocusUi } from '../utils/touchFocusGuard';

/**
 * The focus of a sheet or a full-screen view in a narrow window: as it opens
 * and closes, it does what a dialog does in a wide one (`DialogTrap`). On
 * touch it leaves the focus alone, so that no keyboard opens or closes.
 */
export const useSheetFocus = (startAtFrame?: boolean) => {
  const beforeRef = useRef<Element | null>(null);
  const frameRef = useRef<HTMLElement | null>(null);

  const onOpenAutoFocus = useCallback(
    (event: Event) => {
      event.preventDefault();
      const frame = event.currentTarget;
      if (touchFocusUi() || !(frame instanceof HTMLElement)) return;
      beforeRef.current = focusedBefore();
      frameRef.current = frame;
      openedFrom(frame, beforeRef.current);
      frame.setAttribute(DIALOG_FRAME_ATTRIBUTE, '');
      dialogStart(frame, startAtFrame).focus();
    },
    [startAtFrame]
  );

  const onCloseAutoFocus = useCallback((event: Event) => {
    event.preventDefault();
    if (!frameRef.current) return;
    returnPlace(frameRef.current, beforeRef.current)?.focus();
    frameRef.current = null;
  }, []);

  return { onOpenAutoFocus, onCloseAutoFocus };
};
