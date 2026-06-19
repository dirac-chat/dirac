import React, { ReactNode } from 'react';

import { Drawer } from '../drawer/Drawer';

type MobileActionMenuProps = {
  open: boolean;
  children: ReactNode;
  requestClose?: () => void;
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
export function MobileActionMenu({ open, children, requestClose }: MobileActionMenuProps) {
  return (
    <Drawer open={open} requestClose={requestClose} scope="mobile-action-menu">
      {children}
    </Drawer>
  );
}
