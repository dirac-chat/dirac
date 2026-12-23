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
import type {
  KeywordMatchMode,
  NotificationDefaults,
  SpecialNotificationDefaults,
} from '../../notifications/types';

/** How each kind of message notifies, as the account keeps it. */
export type NotifyLevels = NotificationDefaults & SpecialNotificationDefaults;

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
  // One account's.
  levels: NotifyLevels;
  keywords: string[];
  keywordMatch: KeywordMatchMode;
  shareActivity: boolean;
  showPresence: boolean;
  // This device's alone: they go by its screen, its connection, its disk.
  zoom: number;
  mediaAutoLoad: MediaAutoLoadMode;
  downloadAsk: boolean;
  downloadNames: DownloadSuffixMode;
  notifyHere: boolean;
  notifyContent: boolean;
  notifySound: boolean;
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
  notifyHere: as('showNotifications'),
  notifyContent: as('showNotificationContent'),
  notifySound: as('isNotificationSounds'),
  levels: {
    get: ({ notificationSettings: { defaults, specials } }) => ({ ...defaults, ...specials }),
    set: (value, { notificationSettings }) => {
      const pick = <T extends object>(of: T): T =>
        Object.fromEntries(
          Object.keys(of).map((kind) => [kind, value[kind as keyof NotifyLevels]])
        ) as T;
      return {
        notificationSettings: {
          ...notificationSettings,
          defaults: pick(notificationSettings.defaults),
          specials: pick(notificationSettings.specials),
        },
      };
    },
  },
  keywords: {
    get: (settings) => settings.notificationSettings.keywords,
    set: (value, { notificationSettings }) => ({
      notificationSettings: { ...notificationSettings, keywords: value },
    }),
  },
  keywordMatch: {
    get: (settings) => settings.notificationSettings.keywordMatchMode ?? 'whole_word',
    set: (value, { notificationSettings }) => ({
      notificationSettings: { ...notificationSettings, keywordMatchMode: value },
    }),
  },
  shareActivity: {
    get: (settings) => !settings.hideActivity,
    set: (value) => ({ hideActivity: !value }),
  },
  showPresence: as('showPresence'),
};

/** Changes some of today's settings, by what they are at that moment. */
const changeAtom = atom(null, (get, set, change: (now: Settings) => Partial<Settings>) => {
  const now = get(settingsAtom);
  set(settingsAtom, { ...now, ...change(now) });
});

/** An equal value keeps its identity, so that nothing is drawn again for it. */
const same = (a: unknown, b: unknown): boolean =>
  Object.is(a, b) || (typeof a === 'object' && JSON.stringify(a) === JSON.stringify(b));

/** The settings one account has to itself. */
export type AccountSettingKey =
  | 'levels'
  | 'keywords'
  | 'keywordMatch'
  | 'shareActivity'
  | 'showPresence';

type Setting<K extends SettingKey> = [SettingValues[K], (value: SettingValues[K]) => void];

type UseSetting = {
  <K extends AccountSettingKey>(key: K, account: string): Setting<K>;
  <K extends Exclude<SettingKey, AccountSettingKey>>(key: K): Setting<K>;
};
/**
 * A setting's value, and what changes it. One of an account's names the
 * account; today's settings hold one for all of them.
 */
export const useSetting: UseSetting = <K extends SettingKey>(key: K): Setting<K> => {
  const lens = LENSES[key] as Lens<SettingValues[K]>;
  const value = useAtomValue(useMemo(() => selectAtom(settingsAtom, lens.get, same), [lens]));
  const change = useSetAtom(changeAtom);
  const set = useCallback(
    (next: SettingValues[K]) => change((now) => lens.set(next, now)),
    [change, lens]
  );
  return [value, set];
};

/** What each of several accounts has set, and what changes it for one of them. */
export function useSettingOf<K extends AccountSettingKey>(
  key: K,
  accounts: readonly string[]
): [Map<string, SettingValues[K]>, (account: string, value: SettingValues[K]) => void] {
  const [value, set] = useSetting<AccountSettingKey>(key, accounts[0]);
  return [
    useMemo(
      () => new Map(accounts.map((account) => [account, value as SettingValues[K]])),
      [accounts, value]
    ),
    useCallback((_account, next) => set(next), [set]),
  ];
}
