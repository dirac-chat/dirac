import React, {
  ComponentProps,
  FocusEvent,
  ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { PopOut as FoldsPopOut } from 'folds';

import { useMenuInDrawer } from '../../hooks/usePointerInput';
import { giveFocusBack } from '../../utils/focusBack';
import { MobileActionMenu } from '../mobile-action-menu';

/**
 * A menu that the keyboard was in gives the focus back as it closes to what
 * had it as it opened. The mouse leaves it as it is: a row that got the focus
 * back would show its button in place of its count.
 */
function GivesFocusBack({ children }: { children: ReactNode }) {
  const before = useRef<Element | null | undefined>(undefined);
  if (before.current === undefined) before.current = document.activeElement;
  /** What had the focus last in the menu, or in a dialog it opened. */
  const last = useRef<{ element: Element; byKeyboard: boolean }>(undefined);
  useLayoutEffect(
    () => () => {
      const active = document.activeElement;
      if (!last.current?.byKeyboard) return;
      if (active !== last.current.element && active !== document.body) return;
      giveFocusBack(before.current ?? null);
    },
    []
  );
  const handleFocus = ({ target }: FocusEvent) => {
    last.current = { element: target, byKeyboard: target.matches(':focus-visible') };
  };
  return (
    <div style={{ display: 'contents' }} onFocus={handleFocus}>
      {children}
    </div>
  );
}

type PopOutProps = ComponentProps<typeof FoldsPopOut> & {
  /** Whether it spans a tablet's window where it opens as a sheet (`Drawer`). */
  wideSheet?: boolean;
  /** For a menu worked with the arrow keys: `GivesFocusBack`. */
  givesFocusBack?: boolean;
};

export function PopOut({
  anchor,
  content,
  children,
  wideSheet,
  givesFocusBack,
  ...props
}: PopOutProps) {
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
      <FoldsPopOut
        anchor={inDrawer ? undefined : anchor}
        content={givesFocusBack ? <GivesFocusBack>{content}</GivesFocusBack> : content}
        {...props}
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
