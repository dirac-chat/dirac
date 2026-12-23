import React, { ComponentProps, useEffect, useLayoutEffect, useState } from 'react';
import { PopOut as FoldsPopOut } from 'folds';

import { useMenuInDrawer } from '../../hooks/usePointerInput';
import { focusInRow } from '../../utils/focusBack';
import { MobileActionMenu } from '../mobile-action-menu';

type PopOutProps = ComponentProps<typeof FoldsPopOut> & {
  /** Whether it spans a tablet's window where it opens as a sheet (`Drawer`). */
  wideSheet?: boolean;
};

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), [tabindex="0"]';

/**
 * What was opened and closed with keys gives the focus back to what had it
 * before: else it is nowhere, and Tab starts over at the top of the window.
 * A mouse leaves the focus alone, as does whatever took it meanwhile.
 */
const useFocusBack = (open: boolean) => {
  useLayoutEffect(() => {
    if (!open) return undefined;
    // The opener, and what it is in: the buttons of a row can go with the focus.
    const trail: Element[] = [];
    for (let at = document.activeElement; at && trail.length < 6; at = at.parentElement) {
      trail.push(at);
    }
    let byKey = false;
    const onKey = () => {
      byKey = true;
    };
    const onPointer = () => {
      byKey = false;
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onPointer, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onPointer, true);
      if (!byKey) return;
      // A room's row can be in another place by now, or gone.
      const inRow = focusInRow(trail[0]);
      requestAnimationFrame(() => {
        const nowhere = document.activeElement === document.body;
        if (nowhere && !trail[0].isConnected && inRow()) return;
        trail.some((near) => {
          if (document.activeElement !== document.body) return true;
          const back = near.matches(FOCUSABLE) ? near : near.querySelector(FOCUSABLE);
          if (near !== document.body && back instanceof HTMLElement) {
            back.focus({ preventScroll: true });
          }
          return false;
        });
      });
    };
  }, [open]);
};

export function PopOut({ anchor, content, children, wideSheet, ...props }: PopOutProps) {
  const inDrawer = useMenuInDrawer(anchor);
  useFocusBack(!!anchor && !inDrawer);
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
