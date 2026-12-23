import React, { ComponentProps, useEffect, useState } from 'react';
import { PopOut as FoldsPopOut } from 'folds';

import { useMenuInDrawer } from '../../hooks/usePointerInput';
import { MobileActionMenu } from '../mobile-action-menu';

type PopOutProps = ComponentProps<typeof FoldsPopOut> & {
  /** Whether it spans a tablet's window where it opens as a sheet (`Drawer`). */
  wideSheet?: boolean;
};

export function PopOut({ anchor, content, children, wideSheet, ...props }: PopOutProps) {
  const inDrawer = useMenuInDrawer(anchor);
  const [dismissedAnchor, setDismissedAnchor] = useState<typeof anchor>();

  useEffect(() => {
    if (!anchor) {
      setDismissedAnchor(undefined);
    }
  }, [anchor]);

  // One place for the children either way: what opens the menu stays mounted
  // when a finger opens it after the mouse did.
  return (
    <>
      <FoldsPopOut anchor={inDrawer ? undefined : anchor} content={content} {...props}>
        {children}
      </FoldsPopOut>
      {inDrawer && anchor && dismissedAnchor !== anchor && (
        <MobileActionMenu open requestClose={() => setDismissedAnchor(anchor)} wide={wideSheet}>
          {content}
        </MobileActionMenu>
      )}
    </>
  );
}
