import type { SettingValue } from '../state/preferences';

export enum ThemeKind {
  Light = 'light',
  Dark = 'dark',
}

/** What the user chose: one theme, or one for each of the system's. */
export type ThemeChoice = {
  theme: SettingValue<'theme'>;
  whenLight: SettingValue<'themeWhenLight'>;
  whenDark: SettingValue<'themeWhenDark'>;
};

export const resolveThemeId = (id: string | undefined, fallback: ThemeKind): ThemeKind => {
  switch (id) {
    case 'light-theme':
    case 'silver-theme':
      return ThemeKind.Light;
    case 'dark-theme':
    case 'butter-theme':
      return ThemeKind.Dark;
    default:
      return fallback;
  }
};

/** The theme to show while the system has `systemTheme`. */
export const resolveTheme = (choice: ThemeChoice, systemTheme: ThemeKind): ThemeKind => {
  const underSystem = systemTheme === ThemeKind.Dark ? choice.whenDark : choice.whenLight;
  const shown = choice.theme === 'system' ? underSystem : choice.theme;
  return shown === 'dark' ? ThemeKind.Dark : ThemeKind.Light;
};
