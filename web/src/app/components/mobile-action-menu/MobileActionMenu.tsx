import React, { ReactNode, useEffect, useRef } from 'react';
import { Overlay, OverlayBackdrop } from 'folds';

import * as css from './MobileActionMenu.css';

type MobileActionMenuProps = {
  open: boolean;
  children: ReactNode;
  requestClose?: () => void;
};

const OPEN_GUARD_MS = 650;

export function MobileActionMenu({ open, children, requestClose }: MobileActionMenuProps) {
  const openedAtRef = useRef(0);

  useEffect(() => {
    if (open) {
      openedAtRef.current = Date.now();
    }
  }, [open]);

  const handleBackdropClick = (evt: React.SyntheticEvent) => {
    evt.preventDefault();
    evt.stopPropagation();
    if (Date.now() - openedAtRef.current < OPEN_GUARD_MS) return;
    requestClose?.();
  };

  const stopPropagation = (evt: React.SyntheticEvent) => {
    evt.stopPropagation();
  };

  return (
    <Overlay
      open={open}
      onContextMenu={handleBackdropClick}
      backdrop={
        <OverlayBackdrop
          onPointerDown={stopPropagation}
          onTouchStart={stopPropagation}
          onClick={handleBackdropClick}
        />
      }
    >
      <div className={css.MobileActionMenuLayout}>
        <div className={css.MobileActionMenuSurface}>{children}</div>
      </div>
    </Overlay>
  );
}
