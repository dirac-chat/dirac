import { useEffect } from 'react';
import { matchPath, useLocation } from 'react-router-dom';
import { useSetMobileNavOpen } from '../state/mobileNav';
import {
  HOME_PATH,
  DIRECT_PATH,
  SPACE_PATH,
  EXPLORE_PATH,
  INBOX_PATH,
} from '../pages/paths';

/**
 * Automatically sync mobile nav open/close state with route changes.
 *
 * - When navigating to a room (sub-path): close the nav (slide content back)
 * - When navigating to a top-level index path: open the nav (nothing to show in content)
 *
 * This replaces the need to modify individual nav item click handlers.
 * Any navigation (Link click, programmatic navigate, etc.) triggers this.
 */
export function useCloseMobileNavOnRoute(): void {
  const location = useLocation();
  const setNavOpen = useSetMobileNavOpen();

  useEffect(() => {
    // Check if we're at an exact top-level index path (no room selected)
    const isIndexRoute =
      matchPath({ path: HOME_PATH, end: true }, location.pathname) ||
      matchPath({ path: DIRECT_PATH, end: true }, location.pathname) ||
      matchPath({ path: SPACE_PATH, end: true }, location.pathname) ||
      matchPath({ path: EXPLORE_PATH, end: true }, location.pathname) ||
      matchPath({ path: INBOX_PATH, end: true }, location.pathname);

    if (isIndexRoute) {
      // At a top-level path with no room content — show the nav
      setNavOpen(true);
    } else {
      // At a room or sub-page — close the nav to show the content
      setNavOpen(false);
    }
  }, [location.pathname, setNavOpen]);
}
