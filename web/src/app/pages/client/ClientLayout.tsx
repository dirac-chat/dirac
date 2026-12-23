import React, {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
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
import { useCloseMobileNavOnRoute } from '../../hooks/useCloseMobileNavOnRoute';
import { hasEarlierRoute } from '../../hooks/useModalHistoryClose';
import { setClientBackHandler } from './androidBack';
import { getHomePath } from '../pathUtils';
import { useAndroidSafeAreaBackground } from '../../hooks/useAndroidSafeAreaBackground';
import { usePageCovered } from '../../utils/pageCover';
import * as css from './MobileLayout.css';
import * as wideCss from './WideLayout.css';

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
  /**
   * What can stand over the page in the window itself: the settings. One
   * element at every width too, so that a window that grows or shrinks past a
   * phone's keeps what is open and written in them.
   */
  over?: ReactNode;
  children: ReactNode;
  /**
   * The running call's frame (`CallFrame`), which lies over the page: part of
   * the page's layer, so that it moves with it and stays under what covers it.
   */
  call?: ReactNode;
};

/** The system's Back in the client, by layout. */
function useClientBack(phone: boolean, isIndexRoute: boolean) {
  const store = useStore();
  const navigate = useNavigate();
  useLayoutEffect(
    () =>
      setClientBackHandler(() => {
        if (phone && (isIndexRoute || store.get(mobileNavOpenAtom))) return false;
        if (hasEarlierRoute(window.history.state)) window.history.back();
        else if (phone) store.set(mobileNavOpenAtom, true);
        else if (!isIndexRoute) navigate(getHomePath(), { replace: true });
        else return false;
        return true;
      }),
    [phone, isIndexRoute, store, navigate]
  );
}

/**
 * The rail, the list and the page: side by side, or on a phone's width in
 * layers, the page over the rail and the list.
 *
 * Both are one set of elements. A window that grows or shrinks past a phone's
 * width, or a phone that is turned, then only changes their styles: the frame
 * of a running call is among them, and a frame that is moved in the document
 * loads again, which would drop the call.
 */
export function ClientLayout({ nav, over, children, call }: ClientLayoutProps) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const isNavOpen = useMobileNavOpenValue() && phone;
  const setNavOpen = useSetMobileNavOpen();
  const covered = usePageCovered();
  const [pageNavPortal, setPageNavPortal] = useState<HTMLElement | null>(null);

  // Auto-open/close nav based on route
  const isIndexRoute = useCloseMobileNavOnRoute(phone);
  useClientBack(phone, isIndexRoute);

  // Swipe right on the content reveals the nav; swipe left on the nav (or on
  // the peeking content sliver) brings the content back — except on index
  // routes, where there is no content.
  const { rootRef, contentRef, scrimRef } = useSwipeToRevealNav({
    canCloseNav: !isIndexRoute,
  });

  // Set safe area background to match what's visually dominant.
  // Nav open → nav background color; nav closed → content/Surface color.
  // Side by side, the page itself sets it.
  const phoneBackground = isNavOpen ? color.Background.Container : color.Surface.Container;
  useAndroidSafeAreaBackground(phone ? phoneBackground : undefined);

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
    <MobileNavPortalContext.Provider value={phone ? pageNavPortal : null}>
      <div
        // Under the settings nothing slides: their own page and menu do.
        ref={phone && !covered ? rootRef : undefined}
        className={
          phone ? css.mobileLayoutRoot : classNames(css.wideLayoutRoot, wideCss.wideLayout)
        }
        data-testid="client-layout"
      >
        {/* Nav layer: SidebarNav + page nav portal target */}
        {/* Whichever layer is out of sight takes no focus and no input: a
            hidden list cannot be tabbed into, and a room slid aside lets go
            of the keyboard. */}
        <div
          className={phone ? css.mobileNavLayer : classNames(css.wideRail, wideCss.wideRail)}
          inert={phone && (!isNavOpen || covered)}
          data-covered={phone && covered}
        >
          <Box shrink="No" className={phone ? css.mobileRail : undefined} data-testid="client-rail">
            {nav}
          </Box>
          {phone && <div ref={pageNavPortalRef} className={css.mobilePageNavPortal} />}
        </div>

        {/* Content layer: slides right to reveal nav */}
        <div
          ref={phone ? contentRef : undefined}
          className={phone ? css.mobileContentLayer : css.widePage}
          data-testid={phone ? 'client-content' : undefined}
          inert={covered}
          data-covered={covered}
        >
          <Box grow="Yes" direction={phone ? 'Column' : undefined} inert={isNavOpen}>
            {children}
          </Box>
          <div className={css.callSlot} inert={isNavOpen}>
            {call}
          </div>
          {/* Tap-to-close scrim overlay — covers the content sliver that peeks
              out beside the open nav */}
          {phone && (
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
          )}
        </div>
        {over}
      </div>
    </MobileNavPortalContext.Provider>
  );
}
