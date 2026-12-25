import { createContext, useContext } from 'react';
import { darkTheme, lightTheme } from 'folds';
import { useSetting } from '../state/preferences';
import { ThemeChoice, ThemeKind, resolveThemeId } from './themePreference';

export { ThemeKind };

export type Theme = {
  /** The class the root element has while the theme shows. */
  id: string;
  kind: ThemeKind;
};

export const LightTheme: Theme = { id: lightTheme, kind: ThemeKind.Light };
export const DarkTheme: Theme = { id: darkTheme, kind: ThemeKind.Dark };

export const themeOf = (kind: ThemeKind): Theme =>
  kind === ThemeKind.Dark ? DarkTheme : LightTheme;

/** The theme an ID names, also one the app no longer has, or the one of the kind given. */
export const getTheme = (id: string | undefined, fallback: ThemeKind): Theme =>
  themeOf(resolveThemeId(id, fallback));

const ThemeContext = createContext<Theme | null>(null);
export const ThemeContextProvider = ThemeContext.Provider;

export const useTheme = (): Theme => {
  const theme = useContext(ThemeContext);
  if (!theme) throw new Error('Theme is not provided!');
  return theme;
};

/** What the user chose, as `resolveTheme` takes it. */
export const useThemeChoice = (): ThemeChoice => {
  const [theme] = useSetting('theme');
  const [whenLight] = useSetting('themeWhenLight');
  const [whenDark] = useSetting('themeWhenDark');
  return { theme, whenLight, whenDark };
};
