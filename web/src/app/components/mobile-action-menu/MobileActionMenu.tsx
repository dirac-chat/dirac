import React, { ReactNode, useEffect, useRef, useState } from 'react';
import { Overlay, OverlayBackdrop } from 'folds';

import * as css from './MobileActionMenu.css';
import { useModalHistoryClose } from '../../hooks/useModalHistoryClose';

type MobileActionMenuProps = {
  open: boolean;
  children: ReactNode;
  requestClose?: () => void;
};

const OPEN_GUARD_MS = 650;

export function MobileActionMenu({ open, children, requestClose }: MobileActionMenuProps) {
  const openedAtRef = useRef(0);
  const [interactionGuard, setInteractionGuard] = useState(true);

  useModalHistoryClose('mobile-action-menu', () => requestClose?.(), open);

  useEffect(() => {
    if (open) {
      openedAtRef.current = Date.now();
      setInteractionGuard(true);
      const timer = window.setTimeout(() => setInteractionGuard(false), OPEN_GUARD_MS);
      return () => window.clearTimeout(timer);
    }
    setInteractionGuard(true);
    return undefined;
  }, [open]);

  const guardedClose = () => {
    if (Date.now() - openedAtRef.current < OPEN_GUARD_MS) return;
    requestClose?.();
  };

  // Desktop: click on the backdrop area dismisses the menu.
  const handleClick = (evt: React.MouseEvent) => {
    evt.preventDefault();
    evt.stopPropagation();
    guardedClose();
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

    if (Date.now() - openedAtRef.current < OPEN_GUARD_MS) return;

    // After requestClose() React removes the overlay from the DOM
    // synchronously.  Some browsers still synthesise a click ~300 ms
    // later at the same coordinates; with the overlay gone the click
    // would land on the timeline (e.g. a reply-preview, opening the
    // image viewer, etc.).  A one-shot capture-phase listener on
    // document absorbs that stray click.
    const absorbClick = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };
    document.addEventListener('click', absorbClick, { capture: true, once: true });
    window.setTimeout(() => document.removeEventListener('click', absorbClick, true), 400);

    requestClose?.();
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
      backdrop={<OverlayBackdrop style={{ touchAction: 'none' }} />}
    >
      <div className={css.MobileActionMenuLayout}>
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
