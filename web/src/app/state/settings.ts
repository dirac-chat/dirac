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
  mediaAutoLoad: boolean;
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
  mediaAutoLoad: true,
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
