import { darkTheme, lightTheme } from 'folds';
import { createContext, useContext, useSyncExternalStore } from 'react';
import { useSetting } from '../state/preferences';
import { resolveTheme, resolveThemeId, type ThemeChoice, ThemeKind } from './themePreference';

export { ThemeKind } from './themePreference';

export type Theme = {
  id: string;
  kind: ThemeKind;
};

export const LightTheme: Theme = { id: lightTheme, kind: ThemeKind.Light };
export const DarkTheme: Theme = { id: darkTheme, kind: ThemeKind.Dark };

const themes = [LightTheme, DarkTheme];
const themeNames: Record<string, string> = {
  [LightTheme.id]: 'Light',
  [DarkTheme.id]: 'Dark',
};
const byKind = {
  [ThemeKind.Light]: LightTheme,
  [ThemeKind.Dark]: DarkTheme,
};

export const useThemes = (): Theme[] => themes;
export const useThemeNames = (): Record<string, string> => themeNames;
export const getTheme = (id: string | undefined, fallback: ThemeKind): Theme =>
  byKind[resolveThemeId(id, fallback)];

const darkMode = () => window.matchMedia('(prefers-color-scheme: dark)');
const getSystemTheme = () => (darkMode().matches ? ThemeKind.Dark : ThemeKind.Light);
const subscribeToSystemTheme = (onChange: () => void) => {
  const query = darkMode();
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
};

export const useSystemThemeKind = (): ThemeKind =>
  useSyncExternalStore(subscribeToSystemTheme, getSystemTheme);

export const useThemeChoice = (): ThemeChoice => {
  const [theme] = useSetting('theme');
  const [whenLight] = useSetting('themeWhenLight');
  const [whenDark] = useSetting('themeWhenDark');
  return { theme, whenLight, whenDark };
};

export const useActiveTheme = (): Theme => {
  const systemTheme = useSystemThemeKind();
  return byKind[resolveTheme(useThemeChoice(), systemTheme)];
};

const ThemeContext = createContext<Theme | null>(null);
export const ThemeContextProvider = ThemeContext.Provider;

export const useTheme = (): Theme => {
  const theme = useContext(ThemeContext);
  if (!theme) {
    throw new Error('No theme provided!');
  }

  return theme;
};
