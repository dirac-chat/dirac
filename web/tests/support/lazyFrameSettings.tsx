import React from 'react';
import { useSettingsBackNav } from '../../src/app/hooks/useSettingsBackNav';

/**
 * Loaded on first use by the lazy-frames harness, which can hold or fail its
 * request. Like the settings, it handles Back itself once it shows.
 */
export function LazyFrameSettings({ requestClose }: { requestClose: () => void }) {
  useSettingsBackNav({
    scope: 'user-settings',
    mobile: true,
    pageOpen: false,
    closeSettings: requestClose,
    backToMenu: () => undefined,
  });
  return <p>Settings content</p>;
}
