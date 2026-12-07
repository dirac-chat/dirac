import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { isDesktopApp } from './desktop';
import { resolveTheme, ThemeKind } from '../hooks/themePreference';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';

/**
 * The theme the page shows (`dark`) and the ones it would show under each
 * of the system's themes: the same twice when the user chose one.
 */
export type ShellAppearance = {
  whenLight: ThemeKind;
  whenDark: ThemeKind;
  dark: boolean;
};

/**
 * The color a browser gives its own bar above the page: the background
 * `index.html` gives the root element in the theme the page shows (until the
 * page runs, its meta tags give the system theme's).
 */
const setBrowserBarColor = (): void => {
  const color = getComputedStyle(document.documentElement).backgroundColor;
  document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((meta) => {
    meta.removeAttribute('media');
    meta.setAttribute('content', color);
  });
};

/** The Android app's listener (MainActivity), on the app's own pages only. */
type AndroidAppearance = { postMessage: (message: string) => void };

/**
 * Tells the app around the page which theme it shows, so that what the app
 * draws itself is in it too, and the next start begins in it: the desktop
 * window's background and title bar, Android's system bars and the window
 * behind the page; in a browser, the color of its bar.
 */
export const reportShellAppearance = (appearance: ShellAppearance): void => {
  setBrowserBarColor();
  if (isDesktopApp()) {
    invoke('set_appearance', appearance).catch(() => undefined);
    return;
  }
  const android = (window as { diracAppearance?: AndroidAppearance }).diracAppearance;
  android?.postMessage(JSON.stringify(appearance));
};

export const useShellAppearance = (themeKind: ThemeKind): void => {
  const [useSystemTheme] = useSetting(settingsAtom, 'useSystemTheme');
  const [themeId] = useSetting(settingsAtom, 'themeId');
  const [lightThemeId] = useSetting(settingsAtom, 'lightThemeId');
  const [darkThemeId] = useSetting(settingsAtom, 'darkThemeId');

  useEffect(() => {
    const preference = { useSystemTheme, themeId, lightThemeId, darkThemeId };
    reportShellAppearance({
      whenLight: resolveTheme(preference, ThemeKind.Light),
      whenDark: resolveTheme(preference, ThemeKind.Dark),
      dark: themeKind === ThemeKind.Dark,
    });
  }, [themeKind, useSystemTheme, themeId, lightThemeId, darkThemeId]);
};
