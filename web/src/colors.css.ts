import { createGlobalTheme, createGlobalThemeContract, globalStyle } from '@vanilla-extract/css';
import { color, darkTheme, lightTheme } from 'folds';

// The app's own color roles beside Folds' `color`. Each is a CSS variable with
// a stable name, so plain CSS can use it too (`var(--dirac-rail)`). The accent
// is not among them: it is `--dirac-accent`, set once in Folds' theme, and
// reaches components through `color.Primary` and `color.Other.FocusRing`.
export const diracColor = createGlobalThemeContract({
  Rail: 'dirac-rail',
  RailTile: 'dirac-tile',
  RailTileHover: 'dirac-tile-hover',
  RailTileSelected: 'dirac-tile-selected',
  RailGroup: 'dirac-group',
  RailGroupLine: 'dirac-group-line',
  AvatarFrame: 'dirac-avatar-frame',
  RailMarker: 'dirac-ring',
  Selected: 'dirac-selected',
  Unread: 'dirac-unread',
  MentionCount: 'dirac-mention',
  OnMentionCount: 'dirac-on-mention',
  MentionSurface: 'dirac-mention-bg',
  MentionBar: 'dirac-mention-bar',
  MentionPill: 'dirac-mention-pill-bg',
  OnMentionPill: 'dirac-mention-pill-fg',
  MentionPillLine: 'dirac-mention-pill-line',
  Link: 'tc-link',
  HeaderLine: 'dirac-header-line',
  HeaderShadow: 'dirac-header-shadow',
});

createGlobalTheme(`:root.${lightTheme}`, diracColor, {
  Rail: '#E8E8E8',
  RailTile: '#FFFFFF',
  RailTileHover: '#F4F4F4',
  RailTileSelected: '#DADADA',
  RailGroup: '#F3F3F3',
  RailGroupLine: '#D2D2D2',
  AvatarFrame: 'rgba(0, 0, 0, 0.14)',
  RailMarker: '#3A3A3A',
  Selected: color.Background.ContainerActive,
  Unread: color.Background.OnContainer,
  MentionCount: 'var(--dirac-critical-fill)',
  OnMentionCount: color.Critical.OnMain,
  MentionSurface: 'rgba(240, 168, 24, 0.14)',
  MentionBar: '#DB9420',
  MentionPill: 'rgba(240, 168, 24, 0.3)',
  OnMentionPill: '#6B4500',
  MentionPillLine: 'rgba(240, 168, 24, 0.55)',
  Link: color.Primary.OnContainer,
  HeaderLine: 'rgba(0, 0, 0, 0.08)',
  HeaderShadow: '0 1px 3px rgba(0, 0, 0, 0.06)',
});

globalStyle(`:root.${lightTheme}`, {
  vars: {
    '--mx-uc-1': '#2C6196',
    '--mx-uc-2': '#962C96',
    '--mx-uc-3': '#2C967C',
    '--mx-uc-4': '#962C46',
    '--mx-uc-5': '#96582C',
    '--mx-uc-6': '#2C8D96',
    '--mx-uc-7': '#462C96',
    '--mx-uc-8': '#2C9646',
  },
});

createGlobalTheme(`:root.${darkTheme}`, diracColor, {
  Rail: '#141414',
  RailTile: '#262626',
  RailTileHover: '#2F2F2F',
  RailTileSelected: '#3D3D3D',
  RailGroup: '#222222',
  RailGroupLine: '#313131',
  AvatarFrame: 'rgba(255, 255, 255, 0.22)',
  RailMarker: '#D4D4D4',
  Selected: color.Background.ContainerActive,
  Unread: color.Background.OnContainer,
  // The solid Critical fill (Folds `criticalFill`): a step deeper than
  // Critical.Main in dark, so its white count reads at 4.5:1.
  MentionCount: 'var(--dirac-critical-fill)',
  OnMentionCount: color.Critical.OnMain,
  MentionSurface: 'rgba(242, 183, 64, 0.1)',
  MentionBar: '#E8A63A',
  MentionPill: 'rgba(242, 183, 64, 0.24)',
  OnMentionPill: '#F5D9A0',
  MentionPillLine: 'rgba(242, 183, 64, 0.45)',
  Link: color.Primary.OnContainer,
  HeaderLine: 'rgba(0, 0, 0, 0.35)',
  HeaderShadow: '0 1px 4px rgba(0, 0, 0, 0.22)',
});

globalStyle(`:root.${darkTheme}`, {
  vars: {
    '--mx-uc-1': '#8CB2D9',
    '--mx-uc-2': '#D98CD9',
    '--mx-uc-3': '#8CD9C6',
    '--mx-uc-4': '#D98C9F',
    '--mx-uc-5': '#D9AC8C',
    '--mx-uc-6': '#8CD2D9',
    '--mx-uc-7': '#9F8CD9',
    '--mx-uc-8': '#8CD99F',
  },
});

globalStyle(`:root.${lightTheme}`, { colorScheme: 'light' });
globalStyle(`:root.${darkTheme}`, { colorScheme: 'dark' });

globalStyle('body', {
  backgroundColor: color.Background.Container,
  color: color.Background.OnContainer,
});
globalStyle("body[data-platform='android']", {
  backgroundColor: `var(--app-android-safe-area-background, ${color.Background.Container})`,
});
