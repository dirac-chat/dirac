import React, {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Box, color } from 'folds';
import { useStore } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import {
  mobileNavOpenAtom,
  useMobileNavOpenValue,
  useSetMobileNavOpen,
} from '../../state/mobileNav';
import { useSwipeToRevealNav } from '../../hooks/useSwipeToRevealNav';
import {
  useCloseMobileNavOnRoute,
  useIsMobileIndexRoute,
} from '../../hooks/useCloseMobileNavOnRoute';
import { hasEarlierRoute } from '../../hooks/useModalHistoryClose';
import { setClientBackHandler } from './androidBack';
import { getHomePath } from '../pathUtils';
import { useAndroidSafeAreaBackground } from '../../hooks/useAndroidSafeAreaBackground';
import * as css from './MobileLayout.css';

/**
 * Context that provides a DOM node for page-level nav (channel list)
 * to portal into on mobile. This lets the channel list render in the
 * nav layer alongside the SidebarNav, even though it's declared inside
 * PageRoot (which is in the content layer of the component tree).
 */
const MobileNavPortalContext = createContext<HTMLElement | null>(null);
export const useMobileNavPortal = () => useContext(MobileNavPortalContext);

type ClientLayoutProps = {
  nav: ReactNode;
  children: ReactNode;
};

function MobileClientLayout({ nav, children }: ClientLayoutProps) {
  const isNavOpen = useMobileNavOpenValue();
  const setNavOpen = useSetMobileNavOpen();
  const store = useStore();
  const [pageNavPortal, setPageNavPortal] = useState<HTMLElement | null>(null);

  // Auto-open/close nav based on route
  const isIndexRoute = useCloseMobileNavOnRoute();

  useLayoutEffect(
    () =>
      setClientBackHandler(() => {
        if (isIndexRoute || store.get(mobileNavOpenAtom)) return false;
        if (hasEarlierRoute(window.history.state)) window.history.back();
        else store.set(mobileNavOpenAtom, true);
        return true;
      }),
    [isIndexRoute, store]
  );

  // Swipe right on the content reveals the nav; swipe left on the nav (or on
  // the peeking content sliver) brings the content back — except on index
  // routes, where there is no content.
  const { rootRef, contentRef, scrimRef } = useSwipeToRevealNav({
    canCloseNav: !isIndexRoute,
  });

  // Set safe area background to match what's visually dominant.
  // Nav open → nav background color; nav closed → content/Surface color.
  useAndroidSafeAreaBackground(isNavOpen ? color.Background.Container : color.Surface.Container);

  const handleOverlayTap = useCallback(() => {
    setNavOpen(false);
  }, [setNavOpen]);

  // Close nav when user taps any link in the channel list.
  // Uses native DOM listener because React synthetic events from portaled
  // content bubble through the React tree (to PageRoot), NOT to the portal
  // container's React parent. Native DOM events DO bubble through the DOM.
  const portalNodeRef = useRef<HTMLElement | null>(null);
  const navClickListenerRef = useRef<((e: Event) => void) | null>(null);
  const setNavOpenRef = useRef(setNavOpen);
  setNavOpenRef.current = setNavOpen;

  const pageNavPortalRef = useCallback((node: HTMLElement | null) => {
    // Clean up previous listener
    if (portalNodeRef.current && navClickListenerRef.current) {
      portalNodeRef.current.removeEventListener('click', navClickListenerRef.current);
    }

    portalNodeRef.current = node;

    if (node) {
      const listener = (e: Event) => {
        const target = e.target as HTMLElement;
        // A control that opens its own menu/drawer (e.g. a room's three-dot
        // button) lives inside the [aria-selected] NavItem row but is NOT
        // navigation. Without this opt-out its click would close the nav,
        // sliding the content layer + scrim over the list behind the menu.
        if (target.closest('[data-nav-keep-open]')) return;
        // Close nav if user clicked a navigation item:
        // - <a> tags: room links (NavLink from react-router)
        // - [aria-selected] elements: NavItem wrappers (rooms AND threads)
        // Thread items use <button> (not <a>), so we need the aria-selected check.
        if (target.closest('a, [aria-selected]')) {
          setNavOpenRef.current(false);
        }
      };
      node.addEventListener('click', listener);
      navClickListenerRef.current = listener;
    } else {
      navClickListenerRef.current = null;
    }

    setPageNavPortal(node);
  }, []);

  return (
    <MobileNavPortalContext.Provider value={pageNavPortal}>
      <div ref={rootRef} className={css.mobileLayoutRoot} data-testid="client-layout">
        {/* Nav layer: SidebarNav + page nav portal target */}
        {/* Whichever layer is out of sight takes no focus and no input: a
            hidden list cannot be tabbed into, and a room slid aside lets go
            of the keyboard. */}
        <div className={css.mobileNavLayer} inert={!isNavOpen}>
          <Box shrink="No" className={css.mobileRail} data-testid="client-rail">
            {nav}
          </Box>
          <div ref={pageNavPortalRef} className={css.mobilePageNavPortal} />
        </div>

        {/* Content layer: slides right to reveal nav */}
        <div ref={contentRef} className={css.mobileContentLayer} data-testid="client-content">
          <Box grow="Yes" direction="Column" inert={isNavOpen}>
            {children}
          </Box>
          {/* Tap-to-close scrim overlay — covers the content sliver that peeks
              out beside the open nav */}
          <button
            ref={scrimRef}
            type="button"
            className={css.mobileContentOverlay}
            data-visible={isNavOpen}
            onClick={handleOverlayTap}
            disabled={!isNavOpen || isIndexRoute}
            tabIndex={isNavOpen && !isIndexRoute ? 0 : -1}
            aria-label="Close navigation"
          />
        </div>
      </div>
    </MobileNavPortalContext.Provider>
  );
}

function WideClientLayout({ nav, children }: ClientLayoutProps) {
  const navigate = useNavigate();
  const isIndexRoute = useIsMobileIndexRoute();
  useLayoutEffect(
    () =>
      setClientBackHandler(() => {
        if (hasEarlierRoute(window.history.state)) window.history.back();
        else if (!isIndexRoute) navigate(getHomePath(), { replace: true });
        else return false;
        return true;
      }),
    [isIndexRoute, navigate]
  );

  return (
    <Box grow="Yes" data-testid="client-layout">
      <Box shrink="No" data-testid="client-rail">
        {nav}
      </Box>
      <Box grow="Yes">{children}</Box>
    </Box>
  );
}

export function ClientLayout({ nav, children }: ClientLayoutProps) {
  const screenSize = useScreenSizeContext();
  if (screenSize === ScreenSize.Mobile) {
    return <MobileClientLayout nav={nav}>{children}</MobileClientLayout>;
  }
  return <WideClientLayout nav={nav}>{children}</WideClientLayout>;
}
