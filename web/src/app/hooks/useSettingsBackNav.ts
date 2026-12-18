import { useEffect, useState } from 'react';
import { useModalHistoryClose } from './useModalHistoryClose';

type SettingsBackNavOptions = {
  /** Unique scope prefix for this settings surface (e.g. `user-settings`). */
  scope: string;
  /** Whether the mobile full-screen presentation is active. */
  mobile: boolean;
  /** True when a settings page (not the menu) is currently shown. */
  pageOpen: boolean;
  /** Close the whole settings surface. */
  closeSettings: () => void;
  /** Return from the current page to the settings menu. */
  backToMenu: () => void;
};

// A settings surface is frequently opened from a touch context menu — a
// `Drawer` (via PopOut/MobileActionMenu) which pushes its own history entry and
// pops it with `history.back()` as it closes. That `back()` is dispatched a
// frame after the menu item is tapped, i.e. right after the freshly-mounted
// settings has pushed its own history token. Without a delay the stale `back()`
// lands on the settings' entry and bounces it straight back out (a brief flash
// then nothing). Arming the settings history a short moment later lets the
// launching menu's history teardown settle first; the delay is far shorter than
// any real back-press and never perceptible.
export const HISTORY_ARM_DELAY_MS = 120;

/**
 * Wires the Android hardware back button for the two navigation levels of a
 * settings surface on mobile:
 *   - menu  -> back closes the settings surface
 *   - page  -> back returns to the menu
 *
 * Both levels are registered here, in declaration order, so their history
 * tokens always stack with the close level *below* the page level — even when
 * the surface is opened straight onto a page (e.g. long-press -> Search Index),
 * where parent/child effect ordering would otherwise reverse them.
 *
 * No-op on desktop: `useModalHistoryClose` self-gates to the mobile/touch
 * history media query, so dismissal there flows through the modal focus trap.
 */
export function useSettingsBackNav({
  scope,
  mobile,
  pageOpen,
  closeSettings,
  backToMenu,
}: SettingsBackNavOptions): void {
  // Defer registering history until the launching menu's teardown has settled
  // (see HISTORY_ARM_DELAY_MS). Resets on each mount, so every open re-arms.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const id = window.setTimeout(() => setArmed(true), HISTORY_ARM_DELAY_MS);
    return () => window.clearTimeout(id);
  }, []);

  // Level 0: closing the surface.
  useModalHistoryClose(scope, closeSettings, armed);
  // Level 1: returning to the menu. Only while a page is open on mobile.
  useModalHistoryClose(`${scope}-page`, backToMenu, armed && mobile && pageOpen);
}
