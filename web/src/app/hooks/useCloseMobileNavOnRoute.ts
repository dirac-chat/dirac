import { useLayoutEffect } from 'react';
import { matchPath, useLocation } from 'react-router-dom';
import { takeCarriedNavOpen } from '../state/updateCarry';
import { useSetMobileNavOpen } from '../state/mobileNav';
import { HOME_PATH, SPACE_PATH, EXPLORE_PATH } from '../pages/paths';
import { useJoinedSelectedSpace } from './router/useSelectedSpace';

/**
 * Whether the current location is an exact top-level index path (home,
 * explore, a space of the account) with no room or sub-page selected. On
 * mobile these routes render nothing in the content layer — the nav IS the page.
 *
 * A space's path fits any address of one part. What the router took for a
 * page of its own (`/create`) names no space, and what names one the account
 * is not in shows a page, the way into it.
 */
export function useIsMobileIndexRoute(): boolean {
  const { pathname } = useLocation();
  const inSpace = useJoinedSelectedSpace() !== undefined;
  const isAt = (path: string) => matchPath({ path, end: true }, pathname) !== null;
  return isAt(HOME_PATH) || isAt(EXPLORE_PATH) || (inSpace && isAt(SPACE_PATH));
}

/**
 * Automatically sync mobile nav open/close state with route changes.
 *
 * - When navigating to a room (sub-path): close the nav (slide content back)
 * - When navigating to a top-level index path: open the nav (nothing to show in content)
 *
 * This replaces the need to modify individual nav item click handlers.
 * Any navigation (Link click, programmatic navigate, etc.) triggers this.
 *
 * `phone` is whether the layout has the panel; one that shows the list beside
 * the page leaves its state alone, and it follows the route again once the
 * layout changes.
 *
 * Returns whether the current route is such an index route, so the layout can
 * gate gestures that would reveal the (empty) content layer.
 */
export function useCloseMobileNavOnRoute(phone: boolean): boolean {
  const location = useLocation();
  const setNavOpen = useSetMobileNavOpen();
  const isIndexRoute = useIsMobileIndexRoute();

  // Before the paint, so a page never shows a frame with the panel in the
  // place the previous page had it.
  useLayoutEffect(() => {
    if (!phone) return;
    if (isIndexRoute) {
      // At a top-level path with no room content — show the nav
      setNavOpen(true);
    } else {
      // At a room or sub-page — close the nav to show the content, unless an
      // update's reload is putting back the list the user had open over it.
      setNavOpen(takeCarriedNavOpen());
    }
    // Re-run on every pathname change, not only when isIndexRoute flips:
    // moving between two rooms must re-close a nav the user swiped open.
  }, [phone, location.pathname, isIndexRoute, setNavOpen]);

  return isIndexRoute;
}
