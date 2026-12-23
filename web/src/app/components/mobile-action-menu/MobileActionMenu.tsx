import React, { ComponentProps, ReactNode, isValidElement, cloneElement } from 'react';
import { FocusTrap } from 'focus-trap-react';

import { Drawer } from '../drawer/Drawer';

type MobileActionMenuProps = {
  open: boolean;
  children: ReactNode;
  requestClose?: () => void;
  /** Whether the sheet spans a tablet's window too (`Drawer`). */
  wide?: boolean;
};

/**
 * Mobile context-menu surface.
 *
 * Historically this was a folds `Overlay` centered modal carrying
 * OPEN_GUARD / DISMISS_LINGER band-aids to absorb stray touch events. It is
 * now a Discord-style bottom-sheet drawer backed by `vaul`, whose native
 * drag / velocity / backdrop / escape gesture handling makes those hacks
 * unnecessary.
 *
 * The public API (`open`, `requestClose`, children) is unchanged so the ~50
 * call sites routed through `PopOut` and the few direct importers keep
 * working without modification.
 */
export function MobileActionMenu({ open, children, requestClose, wide }: MobileActionMenuProps) {
  // Desktop popouts pass a focus-trap boundary. On mobile Radix owns the whole
  // drawer's focus scope, including nested surfaces; a second trap fights it.
  const trap =
    isValidElement<ComponentProps<typeof FocusTrap>>(children) && children.type === FocusTrap
      ? children
      : undefined;
  const content = trap ? cloneElement(trap, { active: false }) : children;
  const close = () => {
    // PopOut callers use this callback to clear their anchor. Radix now owns
    // dismissal, so preserve that contract without activating the old trap.
    trap?.props.focusTrapOptions?.onDeactivate?.();
    requestClose?.();
  };
  return (
    <Drawer open={open} requestClose={close} scope="mobile-action-menu" wide={wide}>
      {content}
    </Drawer>
  );
}
