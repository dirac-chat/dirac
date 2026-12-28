import React, { ReactNode, useLayoutEffect } from 'react';
import { resolveTheme } from '../hooks/themePreference';
import {
  DarkTheme,
  LightTheme,
  Theme,
  ThemeContextProvider,
  ThemeKind,
  themeOf,
  useThemeChoice,
} from '../hooks/useTheme';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useSetting } from '../state/preferences';
import { useShellAppearance } from '../utils/shellAppearance';
import { LARGE_TEXT, textScale, textSizeChanged } from '../utils/textScale';

/** Shows the page in the theme, without color and at the zoom the settings say. */
const useAppearance = (): Theme => {
  const choice = useThemeChoice();
  const systemDark = useMediaQuery('(prefers-color-scheme: dark)');
  const theme = themeOf(resolveTheme(choice, systemDark ? ThemeKind.Dark : ThemeKind.Light));
  const [gray] = useSetting('monochrome');
  const [zoom] = useSetting('zoom');

  // Before anything is painted, and before the bars of the window are told
  // the color below.
  useLayoutEffect(() => {
    const { classList } = document.documentElement;
    [LightTheme, DarkTheme].forEach(({ id }) => classList.toggle(id, id === theme.id));
  }, [theme]);
  useLayoutEffect(() => {
    document.documentElement.style.filter = gray ? 'grayscale(1)' : '';
  }, [gray]);
  useLayoutEffect(() => {
    const page = document.documentElement;
    page.style.fontSize = zoom === 100 ? '' : `calc(1em * ${zoom / 100})`;
    // The system or the browser can make the text larger too.
    page.classList.toggle(LARGE_TEXT, textScale() > 1);
    textSizeChanged();
  }, [zoom]);
  useShellAppearance(theme.kind);

  return theme;
};

export function AuthRouteThemeManager({ children }: { children: ReactNode }) {
  return <ThemeContextProvider value={useAppearance()}>{children}</ThemeContextProvider>;
}

/** For the pages before a sign-in, which draw nothing by the theme themselves. */
export function UnAuthRouteThemeManager() {
  useAppearance();
  return null;
}
