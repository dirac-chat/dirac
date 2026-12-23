import { useCallback, useMemo } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import { selectAtom } from 'jotai/utils';
import {
  MediaAutoLoadMode,
  MessageLayout,
  MessageSpacing,
  Settings,
  settingsAtom,
} from '../../state/settings';
import type { DownloadSaveMode } from '../../state/downloads';
import type { DownloadSuffixMode } from '../../utils/downloadName';
import type { ImageCompressionSettings } from '../../utils/media/compression/types';
import { ThemeKind, resolveThemeId } from '../../hooks/themePreference';

/**
 * Every setting the pages read and change, by one name each, as the pages
 * mean it. They know nothing of how it is kept: today all of it is this
 * device's, in the settings of `state/settings.ts` in the forms those have.
 */
export type SettingValues = {
  // The person's: one set for all their accounts, on all their devices.
  theme: 'system' | 'light' | 'dark';
  monochrome: boolean;
  messageLayout: 'modern' | 'compact';
  messageSpacing: MessageSpacing;
  pictureNameColors: boolean;
  hour24Clock: boolean;
  dateFormat: string;
  timeZone: string;
  enterKey: 'send' | 'newline';
  markdown: boolean;
  showMembership: boolean;
  showProfileChanges: boolean;
  showDeleted: boolean;
  showHiddenEvents: boolean;
  developerTools: boolean;
  linkPreviews: boolean;
  askBeforeLinks: boolean;
  imageThumbnails: boolean;
  imageFit: 'whole' | 'fill';
  imageFitSwap: boolean;
  imagesInARow: 'line' | 'lines' | 'apart';
  imageCompression: ImageCompressionSettings;
  // This device's alone: they go by its screen, its connection, its disk.
  zoom: number;
  mediaAutoLoad: MediaAutoLoadMode;
  downloadAsk: boolean;
  downloadNames: DownloadSuffixMode;
};
export type SettingKey = keyof SettingValues;

/** How a setting is read from today's settings and written into them. */
type Lens<V> = {
  get: (settings: Settings) => V;
  set: (value: V, settings: Settings) => Partial<Settings>;
};

const as = <K extends keyof Settings>(key: K): Lens<NonNullable<Settings[K]>> => ({
  get: (settings) => settings[key] as NonNullable<Settings[K]>,
  set: (value) => ({ [key]: value } as Partial<Settings>),
});
const not = (key: 'hideMembershipEvents' | 'hideNickAvatarEvents'): Lens<boolean> => ({
  get: (settings) => !settings[key],
  set: (value) => ({ [key]: !value }),
});

const THEME_IDS = { light: 'light-theme', dark: 'dark-theme' };

/**
 * The theme chosen. Settings could once name a theme for the system's light
 * and another for its dark: the same one for both is that theme, chosen.
 */
export const chosenTheme = (
  settings: Pick<Settings, 'useSystemTheme' | 'themeId' | 'lightThemeId' | 'darkThemeId'>
): SettingValues['theme'] => {
  if (settings.useSystemTheme === false) return resolveThemeId(settings.themeId, ThemeKind.Light);
  const light = resolveThemeId(settings.lightThemeId, ThemeKind.Light);
  const dark = resolveThemeId(settings.darkThemeId, ThemeKind.Dark);
  return light === dark ? light : 'system';
};

export const LENSES: { [K in SettingKey]: Lens<SettingValues[K]> } = {
  theme: {
    get: chosenTheme,
    set: (value, settings) => ({
      useSystemTheme: value === 'system',
      themeId: value === 'system' ? settings.themeId : THEME_IDS[value],
      lightThemeId: undefined,
      darkThemeId: undefined,
    }),
  },
  monochrome: {
    get: (settings) => settings.monochromeMode === true,
    set: (value) => ({ monochromeMode: value }),
  },
  messageLayout: {
    get: (settings) => (settings.messageLayout === MessageLayout.Compact ? 'compact' : 'modern'),
    set: (value) => ({
      messageLayout: value === 'compact' ? MessageLayout.Compact : MessageLayout.Modern,
    }),
  },
  messageSpacing: as('messageSpacing'),
  pictureNameColors: as('pictureNameColors'),
  hour24Clock: as('hour24Clock'),
  dateFormat: as('dateFormatString'),
  timeZone: as('timeZone'),
  enterKey: {
    get: (settings) => (settings.enterForNewline ? 'newline' : 'send'),
    set: (value) => ({ enterForNewline: value === 'newline' }),
  },
  markdown: as('isMarkdown'),
  showMembership: not('hideMembershipEvents'),
  showProfileChanges: not('hideNickAvatarEvents'),
  showDeleted: as('showRedactedContent'),
  showHiddenEvents: as('showHiddenEvents'),
  developerTools: as('developerTools'),
  linkPreviews: as('urlPreview'),
  askBeforeLinks: as('confirmExternalLinks'),
  imageThumbnails: as('timelineImageThumbnails'),
  imageFit: {
    get: (settings) => (settings.shrinkTimelineImages ? 'whole' : 'fill'),
    set: (value) => ({ shrinkTimelineImages: value === 'whole' }),
  },
  imageFitSwap: as('hoverSwapTimelineImageFit'),
  imagesInARow: {
    get: (settings) => {
      if (!settings.compactImageAttachmentMessages) return 'apart';
      return settings.wrapCompactImageAttachmentMessages ? 'lines' : 'line';
    },
    set: (value) =>
      value === 'apart'
        ? { compactImageAttachmentMessages: false }
        : {
            compactImageAttachmentMessages: true,
            wrapCompactImageAttachmentMessages: value === 'lines',
          },
  },
  imageCompression: as('imageCompression'),
  zoom: as('pageZoom'),
  mediaAutoLoad: {
    get: (settings) => settings.mediaAutoLoad,
    // Chosen here, the question at the first start has its answer.
    set: (value) => ({ mediaAutoLoad: value, mediaAutoLoadDecided: true }),
  },
  downloadAsk: {
    get: (settings) => settings.downloadSaveMode === 'ask',
    set: (value) => ({ downloadSaveMode: (value ? 'ask' : 'default') as DownloadSaveMode }),
  },
  downloadNames: as('downloadFilenameSuffix'),
};

/** Changes some of today's settings, by what they are at that moment. */
const changeAtom = atom(null, (get, set, change: (now: Settings) => Partial<Settings>) => {
  const now = get(settingsAtom);
  set(settingsAtom, { ...now, ...change(now) });
});

/** A setting's value, and what changes it. */
export const useSetting = <K extends SettingKey>(
  key: K
): [SettingValues[K], (value: SettingValues[K]) => void] => {
  const lens = LENSES[key] as Lens<SettingValues[K]>;
  const value = useAtomValue(useMemo(() => selectAtom(settingsAtom, lens.get), [lens]));
  const change = useSetAtom(changeAtom);
  const set = useCallback(
    (next: SettingValues[K]) => change((now) => lens.set(next, now)),
    [change, lens]
  );
  return [value, set];
};
