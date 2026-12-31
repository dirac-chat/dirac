import React, {
  ComponentProps,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import { PopOut as FoldsPopOut } from 'folds';

import { useMenuInDrawer } from '../../hooks/usePointerInput';
import { focusIsOwed, owesFocus, placeIn, returnPlace, trailOf } from '../../utils/dialogFocus';
import { focusInRow } from '../../utils/focusBack';
import { touchFocusUi } from '../../utils/touchFocusGuard';
import { MobileActionMenu } from '../mobile-action-menu';
import { keepInside } from './keptInside';
import * as css from './popout.css';

type PopOutProps = ComponentProps<typeof FoldsPopOut> & {
  /** Whether it spans a tablet's window where it opens as a sheet (`Drawer`). */
  wideSheet?: boolean;
};

/**
 * What was opened and closed with keys gives the focus back to what had it
 * before: else it is nowhere, and Tab starts over at the top of the window.
 * A mouse leaves the focus alone, as does whatever took it meanwhile. A sheet
 * does that itself (`useSheetFocus`), but where its opener went with it.
 */
const useFocusBack = (open: boolean, sheet: boolean) => {
  useLayoutEffect(() => {
    if (!open) return undefined;
    // The opener, and what it is in: the buttons of a row can go with the focus.
    const trail = trailOf(document.activeElement);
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
      if (!byKey || (sheet && touchFocusUi())) return;
      // A room's row can be in another place by now, or gone.
      const inRow = focusInRow(trail[0]);
      const given = owesFocus(trail);
      requestAnimationFrame(() => {
        given();
        // A dialog that the menu opened gives it back itself.
        if (document.activeElement !== document.body) return;
        if (sheet && trail[0].isConnected) return;
        if (!trail[0].isConnected && inRow()) return;
        const place = placeIn(trail);
        if (place) place.focus({ preventScroll: true });
        // The menu this one was in gives it back to its own opener.
        else if (!focusIsOwed()) returnPlace(null, trail[0])?.focus({ preventScroll: true });
      });
    };
  }, [open, sheet]);
};

/**
 * Keeps what is open beside something all in the window, also when the window
 * or what is in it changes its size. Folds has found its place before.
 */
const useKeptInside = ({ anchor, position, align, offset, alignOffset }: Partial<PopOutProps>) => {
  const layer = useRef<HTMLDivElement>(null);
  const keep = useCallback(() => {
    const box = layer.current?.firstElementChild;
    if (anchor && box instanceof HTMLElement) keepInside(box, anchor);
  }, [anchor]);
  useLayoutEffect(keep, [keep, position, align, offset, alignOffset]);
  // After Folds has set its own listener, which goes first.
  useEffect(() => {
    const box = layer.current?.firstElementChild;
    if (!box) return undefined;
    const observer = new ResizeObserver(keep);
    observer.observe(box);
    window.addEventListener('resize', keep);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', keep);
    };
  }, [keep, position, align, offset, alignOffset]);
  return layer;
};

export function PopOut({ anchor, content, children, wideSheet, className, ...props }: PopOutProps) {
  const inDrawer = useMenuInDrawer(anchor);
  const layer = useKeptInside({ ...props, anchor: inDrawer ? undefined : anchor });
  useFocusBack(!!anchor, inDrawer);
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
      <FoldsPopOut
        anchor={inDrawer ? undefined : anchor}
        content={content}
        {...props}
        className={classNames(css.Layer, className)}
        ref={layer}
      >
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
