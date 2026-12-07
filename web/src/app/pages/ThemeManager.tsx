import React, { ReactNode, useLayoutEffect } from 'react';
import {
  DarkTheme,
  LightTheme,
  ThemeContextProvider,
  ThemeKind,
  useActiveTheme,
} from '../hooks/useTheme';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';
import { useShellAppearance } from '../utils/shellAppearance';

function useDocumentTheme(themeKind: ThemeKind, monochrome: boolean) {
  useShellAppearance(themeKind);
  useLayoutEffect(() => {
    const { classList } = document.documentElement;
    const dark = themeKind === ThemeKind.Dark;
    classList.toggle(LightTheme.id, !dark);
    classList.toggle(DarkTheme.id, dark);
    document.body.style.filter = monochrome ? 'grayscale(1)' : '';
  }, [themeKind, monochrome]);
}

export function UnAuthRouteThemeManager() {
  const activeTheme = useActiveTheme();
  useDocumentTheme(activeTheme.kind, false);
  return null;
}

export function AuthRouteThemeManager({ children }: { children: ReactNode }) {
  const activeTheme = useActiveTheme();
  const [monochromeMode] = useSetting(settingsAtom, 'monochromeMode');
  useDocumentTheme(activeTheme.kind, monochromeMode === true);

  return <ThemeContextProvider value={activeTheme}>{children}</ThemeContextProvider>;
}
