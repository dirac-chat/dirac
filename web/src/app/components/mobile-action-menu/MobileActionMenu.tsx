import React, { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Overlay, OverlayBackdrop } from 'folds';

import * as css from './MobileActionMenu.css';
import { useModalHistoryClose } from '../../hooks/useModalHistoryClose';

type MobileActionMenuProps = {
  open: boolean;
  children: ReactNode;
  requestClose?: () => void;
};

const OPEN_GUARD_MS = 650;

// How long to keep the overlay mounted (but invisible) after dismissal,
// so it can absorb stray click/pointer events the browser synthesises
// from the touch sequence.  500 ms covers even slow Android devices.
const DISMISS_LINGER_MS = 500;

export function MobileActionMenu({ open, children, requestClose }: MobileActionMenuProps) {
  const openedAtRef = useRef(0);
  const [interactionGuard, setInteractionGuard] = useState(true);
  // When true the menu content is hidden but the overlay remains mounted
  // to absorb stray events before we actually unmount.
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<number>();

  const doClose = useCallback(() => {
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
    setClosing(false);
    requestClose?.();
  }, [requestClose]);

  useModalHistoryClose('mobile-action-menu', doClose, open);

  useEffect(() => {
    if (open) {
      openedAtRef.current = Date.now();
      setInteractionGuard(true);
      setClosing(false);
      const timer = window.setTimeout(() => setInteractionGuard(false), OPEN_GUARD_MS);
      return () => window.clearTimeout(timer);
    }
    setInteractionGuard(true);
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
    return undefined;
  }, [open]);

  // Clean up on unmount
  useEffect(
    () => () => {
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
    },
    []
  );

  // Begin the close sequence: hide content immediately, keep overlay
  // mounted for DISMISS_LINGER_MS, then actually unmount.
  const beginClose = useCallback(() => {
    if (closing) return;
    if (Date.now() - openedAtRef.current < OPEN_GUARD_MS) return;

    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = undefined;
      requestClose?.();
    }, DISMISS_LINGER_MS);
  }, [closing, requestClose]);

  // Desktop: click on the backdrop area dismisses the menu.
  const handleClick = (evt: React.MouseEvent) => {
    evt.preventDefault();
    evt.stopPropagation();
    beginClose();
  };

  // Block all touch phases so the browser cannot interpret the dismiss
  // gesture as a scroll, pan, or tap on whatever sits behind the overlay.
  const handleTouch = (evt: React.TouchEvent) => {
    evt.preventDefault();
    evt.stopPropagation();
  };

  const handleTouchEnd = (evt: React.TouchEvent) => {
    evt.preventDefault();
    evt.stopPropagation();
    beginClose();
  };

  // Pointer events (pointerdown/pointerup) are a separate track from
  // touch events and must also be blocked, otherwise pointerup can be
  // retargeted to the timeline after the overlay is removed.
  const handlePointer = (evt: React.PointerEvent) => {
    evt.preventDefault();
    evt.stopPropagation();
  };

  const stopPropagation = (evt: React.SyntheticEvent) => {
    evt.stopPropagation();
  };

  return (
    <Overlay
      open={open}
      style={{ touchAction: 'none' }}
      onClick={handleClick}
      onContextMenu={handleClick}
      onTouchStart={handleTouch}
      onTouchMove={handleTouch}
      onTouchEnd={handleTouchEnd}
      onPointerDown={handlePointer}
      onPointerUp={handlePointer}
      backdrop={
        <OverlayBackdrop
          style={{ touchAction: 'none', ...(closing ? { opacity: 0 } : undefined) }}
        />
      }
    >
      <div
        className={css.MobileActionMenuLayout}
        style={closing ? { visibility: 'hidden' } : undefined}
      >
        <div
          className={css.MobileActionMenuSurface}
          role="presentation"
          style={interactionGuard ? { pointerEvents: 'none' } : undefined}
          onClick={stopPropagation}
          onTouchStart={stopPropagation}
          onTouchMove={stopPropagation}
          onTouchEnd={stopPropagation}
          onPointerDown={stopPropagation}
          onPointerUp={stopPropagation}
        >
          {children}
        </div>
      </div>
    </Overlay>
  );
}
