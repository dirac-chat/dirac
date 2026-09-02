import { atom } from 'jotai';
import { DEFAULT_NOTIFICATION_SETTINGS } from '../notifications/settings';
import { NotificationSettings } from '../notifications/types';
import { isAndroid } from '../utils/user-agent';
import type { DownloadSuffixMode } from '../utils/downloadName';
import type { DownloadSaveMode } from './downloads';
import type {
  CategoryThresholdSetting,
  CompressionCategory,
  ImageCompressionSettings,
} from '../utils/media/compression/types';
import {
  COMPRESSION_CATEGORIES,
  DEFAULT_IMAGE_COMPRESSION_SETTINGS,
} from '../utils/media/compression/constants';

const STORAGE_KEY = 'settings';
export type DateFormat =
  | 'D MMM YYYY'
  | 'DD/MM/YYYY'
  | 'MM/DD/YYYY'
  | 'YYYY/MM/DD'
  | 'YYYY-MM-DD'
  | '';
export type MessageSpacing = '0' | '100' | '200' | '300' | '400' | '500';
export type ImageViewerMetadataPanelTab = 'metadata' | 'character-card' | 'generation-metadata';
/**
 * When media is fetched without being asked for. `unmetered` only means
 * anything in the Android shell, which is the only place with a native
 * metered-network signal (`tauri-plugin-connectivity`); elsewhere it is read
 * as `always`.
 */
export type MediaAutoLoadMode = 'always' | 'unmetered' | 'never';
export enum MessageLayout {
  Modern = 0,
  Compact = 1,
  Bubble = 2,
}

export interface Settings {
  themeId?: string;
  useSystemTheme: boolean;
  lightThemeId?: string;
  darkThemeId?: string;
  monochromeMode?: boolean;
  isMarkdown: boolean;
  editorToolbar: boolean;
  twitterEmoji: boolean;
  roundAvatars: boolean;
  pageZoom: number;
  hideActivity: boolean;
  followingConversationAvatarStack: boolean;

  isPeopleDrawer: boolean;
  memberSortFilterIndex: number;
  enterForNewline: boolean;
  messageLayout: MessageLayout;
  messageSpacing: MessageSpacing;
  hideMembershipEvents: boolean;
  hideNickAvatarEvents: boolean;
  mediaAutoLoad: MediaAutoLoadMode;
  // Whether the user has answered the one-time "load media on mobile data?"
  // prompt. Only ever asked in the Android shell, where `unmetered` is a real
  // answer. Per-device (localStorage), like the setting it guards.
  mediaAutoLoadDecided: boolean;
  urlPreview: boolean;
  encUrlPreview: boolean;
  // Whether the user has been asked about (and made a choice on) encrypted-room
  // link previews. encUrlPreview defaults off for privacy, but that's too
  // non-obvious to discover — when this is false we surface a one-time prompt in
  // the first encrypted room so the choice is explicit. Per-device (localStorage),
  // so a fresh login on a new device prompts again.
  encUrlPreviewDecided: boolean;
  showHiddenEvents: boolean;
  showRedactedContent: boolean;
  legacyUsernameColor: boolean;
  compactImageAttachmentMessages: boolean;
  wrapCompactImageAttachmentMessages: boolean;
  timelineImageThumbnails: boolean;
  shrinkTimelineImages: boolean;
  hoverSwapTimelineImageFit: boolean;
  imageViewerThumbnailGallery: boolean;
  imageViewerInfoPanel: boolean;
  imageViewerMetadataPanelTab: ImageViewerMetadataPanelTab;
  imageViewerAutoLoadExtraMetadata: boolean;

  // Append a short deterministic code before the extension of downloaded files so
  // distinct attachments never collide on name. Defaults to 'all' on Android
  // (where the OS save dialog otherwise corrupts the extension on collision) and
  // 'generic' elsewhere (tidy placeholder names without touching real filenames).
  downloadFilenameSuffix: DownloadSuffixMode;
  // Desktop only: whether downloads prompt for a save location ('ask') or save
  // silently to the default folder ('default'). Android always uses the SAF picker.
  downloadSaveMode: DownloadSaveMode;

  showNotifications: boolean;
  isNotificationSounds: boolean;
  notificationSettings: NotificationSettings;
  confirmExternalLinks: boolean;

  encryptedSearchIndex: boolean;

  hour24Clock: boolean;
  dateFormatString: string;

  // Whether the hidden-media lists (per-user media filter + per-room media
  // auto-load switch) sync through account data. Deliberately per-device and
  // NOT itself synced: a user may want someone's media filtered on mobile
  // while leaving desktop unfiltered.
  syncHiddenMediaLists: boolean;

  // Opt-in original-image compression + unconditional geo-strip. Per-device.
  imageCompression: ImageCompressionSettings;

  developerTools: boolean;
}

const defaultSettings: Settings = {
  themeId: undefined,
  useSystemTheme: true,
  lightThemeId: undefined,
  darkThemeId: undefined,
  monochromeMode: false,
  isMarkdown: true,
  editorToolbar: false,
  twitterEmoji: true,
  roundAvatars: true,
  pageZoom: 100,
  hideActivity: false,
  followingConversationAvatarStack: true,

  isPeopleDrawer: true,
  memberSortFilterIndex: 0,
  enterForNewline: false,
  messageLayout: 0,
  messageSpacing: '400',
  hideMembershipEvents: false,
  hideNickAvatarEvents: true,
  mediaAutoLoad: 'always',
  mediaAutoLoadDecided: false,
  urlPreview: true,
  encUrlPreview: false,
  encUrlPreviewDecided: false,
  showHiddenEvents: false,
  showRedactedContent: false,
  legacyUsernameColor: false,
  compactImageAttachmentMessages: true,
  wrapCompactImageAttachmentMessages: false,
  timelineImageThumbnails: true,
  shrinkTimelineImages: true,
  hoverSwapTimelineImageFit: true,
  imageViewerThumbnailGallery: true,
  imageViewerInfoPanel: false,
  imageViewerMetadataPanelTab: 'metadata',
  imageViewerAutoLoadExtraMetadata: false,

  downloadFilenameSuffix: isAndroid() ? 'all' : 'generic',
  downloadSaveMode: 'ask',

  showNotifications: true,
  isNotificationSounds: true,
  notificationSettings: DEFAULT_NOTIFICATION_SETTINGS,
  confirmExternalLinks: true,

  encryptedSearchIndex: true,

  hour24Clock: false,
  dateFormatString: 'D MMM YYYY',

  syncHiddenMediaLists: true,

  imageCompression: DEFAULT_IMAGE_COMPRESSION_SETTINGS,

  developerTools: false,
};

const MEDIA_AUTO_LOAD_MODES: MediaAutoLoadMode[] = ['always', 'unmetered', 'never'];

/**
 * Read a stored `mediaAutoLoad` value, which may predate the enum.
 *
 * It used to be a boolean, and the third state ("only on unmetered networks")
 * was grafted onto the ends of that scale: `true` was the default everyone-gets
 * behavior, `false` an explicit opt-out. Anything unrecognizable — a value
 * from a future version, or hand-edited storage — falls back to the default
 * rather than to `never`: silently hiding every image is the worse surprise.
 */
export const migrateMediaAutoLoad = (stored: unknown): MediaAutoLoadMode => {
  if (stored === true) return 'always';
  if (stored === false) return 'never';
  if (MEDIA_AUTO_LOAD_MODES.includes(stored as MediaAutoLoadMode)) {
    return stored as MediaAutoLoadMode;
  }
  return defaultSettings.mediaAutoLoad;
};

export const getSettings = () => {
  const settings = localStorage.getItem(STORAGE_KEY);
  if (settings === null) return defaultSettings;
  const parsed = JSON.parse(settings) as Partial<Settings>;
  // Migration: existing installs predate `encUrlPreviewDecided`, so it would
  // default to false and re-prompt users who had already chosen. If they had
  // encrypted previews turned on, that's an explicit choice — mark it decided so
  // the first-run prompt doesn't appear. (Explicit-off is indistinguishable from
  // never-set, so those users get prompted once, which is harmless.)
  const encUrlPreviewDecided = parsed.encUrlPreviewDecided ?? parsed.encUrlPreview === true;
  // Migration: `mediaAutoLoad` was a boolean before it grew the unmetered
  // state. Its `Partial<Settings>` type is a lie for storage written by an
  // older build, so the raw value is what gets migrated.
  const storedMediaAutoLoad: unknown = parsed.mediaAutoLoad;
  const mediaAutoLoad = migrateMediaAutoLoad(storedMediaAutoLoad);
  // A pre-enum install with auto-load turned off had already made the "never"
  // choice by hand — prompting it again would only offer to undo that. `true`
  // and absent are indistinguishable from the untouched default, so those
  // upgraders get asked once.
  const mediaAutoLoadDecided = parsed.mediaAutoLoadDecided ?? storedMediaAutoLoad === false;
  // Backfill the compression block so installs predating it (or predating any
  // individual category) get the full default shape without clobbering choices.
  const storedCompression = parsed.imageCompression;
  const imageCompression: ImageCompressionSettings = {
    ...DEFAULT_IMAGE_COMPRESSION_SETTINGS,
    ...storedCompression,
    categories: COMPRESSION_CATEGORIES.reduce<
      Record<CompressionCategory, CategoryThresholdSetting>
    >(
      (acc, category) => {
        acc[category] = {
          ...DEFAULT_IMAGE_COMPRESSION_SETTINGS.categories[category],
          ...storedCompression?.categories?.[category],
        };
        return acc;
      },
      { ...DEFAULT_IMAGE_COMPRESSION_SETTINGS.categories }
    ),
  };
  return {
    ...defaultSettings,
    ...parsed,
    encUrlPreviewDecided,
    mediaAutoLoad,
    mediaAutoLoadDecided,
    imageCompression,
    notificationSettings: {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      ...parsed.notificationSettings,
      defaults: {
        ...DEFAULT_NOTIFICATION_SETTINGS.defaults,
        ...parsed.notificationSettings?.defaults,
      },
      specials: {
        ...DEFAULT_NOTIFICATION_SETTINGS.specials,
        ...parsed.notificationSettings?.specials,
      },
      keywords: [
        ...(parsed.notificationSettings?.keywords ?? DEFAULT_NOTIFICATION_SETTINGS.keywords),
      ],
      roomOverrides: {
        ...parsed.notificationSettings?.roomOverrides,
      },
    },
  };
};

export const setSettings = (settings: Settings) => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
};

const baseSettings = atom<Settings>(getSettings());
export const settingsAtom = atom<Settings, [Settings], undefined>(
  (get) => get(baseSettings),
  (get, set, update) => {
    set(baseSettings, update);
    setSettings(update);
  }
);
