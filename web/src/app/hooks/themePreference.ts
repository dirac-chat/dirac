export enum ThemeKind {
  Light = 'light',
  Dark = 'dark',
}

type ThemePreferences = {
  useSystemTheme?: boolean;
  themeId?: string;
  lightThemeId?: string;
  darkThemeId?: string;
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

export const resolveTheme = (settings: ThemePreferences, systemTheme: ThemeKind): ThemeKind => {
  if (settings.useSystemTheme === false) return resolveThemeId(settings.themeId, ThemeKind.Light);

  const preferredId = systemTheme === ThemeKind.Dark ? settings.darkThemeId : settings.lightThemeId;
  return resolveThemeId(preferredId, systemTheme);
};
