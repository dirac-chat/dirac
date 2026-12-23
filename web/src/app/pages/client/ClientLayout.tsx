import React, {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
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
 * The element beside the rail that holds the list of a page (the channel
 * list), on every width. `PageRoot` declares the list with its page, in the
 * content layer of the component tree, and renders it there: on a phone in the
 * nav layer the content slides over, on a wide window before the content.
 */
const MobileNavPortalContext = createContext<HTMLElement | null>(null);
export const useMobileNavPortal = () => useContext(MobileNavPortalContext);

const createListPlace = () => {
  const place = document.createElement('div');
  place.style.display = 'contents';
  return place;
};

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
 * width, or a phone that is turned, then only changes their styles: the list
 * and the page keep their state, and so does the frame of a running call,
 * which would load again and drop the call if it were moved in the document.
 */
export function ClientLayout({ nav, over, children, call }: ClientLayoutProps) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const isNavOpen = useMobileNavOpenValue() && phone;
  const setNavOpen = useSetMobileNavOpen();
  const covered = usePageCovered();

  // Made here rather than by React, so that it is there for the first render
  // of the list, which would otherwise start over when its place appears.
  const [listPlace] = useState(createListPlace);
  const listHostRef = useCallback(
    (host: HTMLElement | null) => host?.append(listPlace),
    [listPlace]
  );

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

  // Close nav when user taps any link in the channel list.
  // Uses native DOM listener because React synthetic events from portaled
  // content bubble through the React tree (to PageRoot), NOT to the portal
  // container's React parent. Native DOM events DO bubble through the DOM.
  useLayoutEffect(() => {
    if (!phone) return undefined;
    const closeOnLink = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      // A control that opens its own menu/drawer (e.g. a room's three-dot
      // button) lives inside the [aria-selected] NavItem row but is NOT
      // navigation. Without this opt-out its click would close the nav,
      // sliding the content layer + scrim over the list behind the menu.
      if (target.closest('[data-nav-keep-open]')) return;
      // Close nav if user clicked a navigation item:
      // - <a> tags: room links (NavLink from react-router)
      // - [aria-selected] elements: NavItem wrappers (rooms AND threads)
      // Thread items use <button> (not <a>), so we need the aria-selected check.
      if (target.closest('a, [aria-selected]')) setNavOpen(false);
    };
    listPlace.addEventListener('click', closeOnLink);
    return () => listPlace.removeEventListener('click', closeOnLink);
  }, [phone, listPlace, setNavOpen]);

  return (
    <MobileNavPortalContext.Provider value={listPlace}>
      <div
        // Under the settings nothing slides: their own page and menu do.
        ref={phone && !covered ? rootRef : undefined}
        className={
          phone ? css.mobileLayoutRoot : classNames(css.wideLayoutRoot, wideCss.wideLayout)
        }
        data-testid="client-layout"
      >
        {/* Nav layer: SidebarNav + the place of the page's list */}
        {/* Whichever layer is out of sight takes no focus and no input: a
            hidden list cannot be tabbed into, and a room slid aside lets go
            of the keyboard. */}
        <div
          className={phone ? css.mobileNavLayer : css.wideNav}
          inert={phone && (!isNavOpen || covered)}
          data-covered={phone && covered}
        >
          <Box
            shrink="No"
            className={phone ? css.mobileRail : classNames(css.wideRail, wideCss.wideRail)}
            data-testid="client-rail"
          >
            {nav}
          </Box>
          <Box
            ref={listHostRef}
            className={phone ? css.mobilePageNavPortal : css.wideList}
            inert={!phone && covered}
            data-covered={covered}
          />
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
              onClick={() => setNavOpen(false)}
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
