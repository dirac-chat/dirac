import { atomWithLocalStorage } from './utils/atomWithLocalStorage';
import { DEFAULT_GLOBAL_NOTIFICATION_SETTINGS } from '../notifications/settings';
import { GlobalNotificationSettings } from '../notifications/types';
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
// The stored values are kept: 2 was the Bubble layout, which is gone and is
// read as Modern (`readMessageLayout`).
export enum MessageLayout {
  Modern = 0,
  Compact = 1,
}

export interface Settings {
  themeId?: string;
  useSystemTheme: boolean;
  lightThemeId?: string;
  darkThemeId?: string;
  monochromeMode?: boolean;
  isMarkdown: boolean;
  editorToolbar: boolean;
  pageZoom: number;
  hideActivity: boolean;
  // Whether member lists and profiles show presence. Turned off, nothing is
  // asked about anyone's presence. Per-device.
  showPresence: boolean;

  isPeopleDrawer: boolean;
  memberSortFilterIndex: number;
  enterForNewline: boolean;
  messageLayout: MessageLayout;
  messageSpacing: MessageSpacing;
  // Senders' names in the timeline and on profiles colored after their
  // profile pictures (`usePictureNameColor`).
  pictureNameColors: boolean;
  hideMembershipEvents: boolean;
  hideNickAvatarEvents: boolean;
  mediaAutoLoad: MediaAutoLoadMode;
  // Whether the user has answered the one-time "load media on mobile data?"
  // prompt. Only ever asked in the Android shell, where `unmetered` is a real
  // answer. Per-device (localStorage), like the setting it guards.
  mediaAutoLoadDecided: boolean;
  // Link previews in encrypted rooms are the account's own answer, kept in
  // `encUrlPreview.ts`.
  urlPreview: boolean;
  showHiddenEvents: boolean;
  showRedactedContent: boolean;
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
  // Android: whether a notification shows what the message says. The lock
  // screen shows only the room's name either way.
  showNotificationContent: boolean;
  // Global levels and keywords only. Per-room overrides used to live in here
  // too; they now have their own per-account atom
  // (`state/roomNotificationOverrides.ts`), because this blob is shared by
  // every account on the device and is on its way to being synced.
  notificationSettings: GlobalNotificationSettings;
  confirmExternalLinks: boolean;

  /**
   * The stored choice to index messages for search, from before the backend
   * kept the index. Every account takes it before it indexes anything,
   * unless it has its own (`OldSearchIndex`); the backend's `searchIndex`
   * stream says what each account does now.
   */
  encryptedSearchIndex: boolean;
  recentMentionsIncludeNames: boolean;

  hour24Clock: boolean;
  dateFormatString: string;
  // The IANA zone every time is shown in (`utils/time.ts`), or '' for the
  // system's own. Per-device, never sent anywhere. Offered only while
  // developer tools are on, but kept and applied when they are turned off.
  timeZone: string;

  // Whether the hidden-media lists (per-user media filter + per-room media
  // auto-load switch) sync through account data. Deliberately per-device and
  // NOT itself synced: a user may want someone's media filtered on mobile
  // while leaving desktop unfiltered.
  syncHiddenMediaLists: boolean;

  // Whether per-room notification overrides sync through account data.
  // Deliberately per-device and NOT itself synced. Global levels never sync.
  syncRoomNotificationOverrides: boolean;

  // Opt-in original-image compression + unconditional geo-strip. Per-device.
  imageCompression: ImageCompressionSettings;
  optimizePackImages: boolean;
  optimizeAvatars: boolean;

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
  pageZoom: 100,
  hideActivity: false,
  showPresence: true,

  isPeopleDrawer: true,
  memberSortFilterIndex: 0,
  enterForNewline: false,
  messageLayout: 0,
  messageSpacing: '400',
  pictureNameColors: false,
  hideMembershipEvents: false,
  hideNickAvatarEvents: true,
  mediaAutoLoad: 'always',
  mediaAutoLoadDecided: false,
  urlPreview: true,
  showHiddenEvents: false,
  showRedactedContent: false,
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
  showNotificationContent: true,
  notificationSettings: DEFAULT_GLOBAL_NOTIFICATION_SETTINGS,
  confirmExternalLinks: true,

  encryptedSearchIndex: true,
  recentMentionsIncludeNames: false,

  hour24Clock: false,
  dateFormatString: 'D MMM YYYY',
  timeZone: '',

  syncHiddenMediaLists: true,
  syncRoomNotificationOverrides: true,

  imageCompression: DEFAULT_IMAGE_COMPRESSION_SETTINGS,
  optimizePackImages: true,
  optimizeAvatars: true,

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

/**
 * Display choices that are no longer offered: what they chose is now simply
 * what the app does (Twemoji, square-ish avatars, the avatar stack of who
 * follows the conversation, names in their role's color). A stored value is
 * dropped when the settings are read, so it is never applied and never
 * written back.
 */
export const RETIRED_SETTINGS = [
  'twitterEmoji',
  'roundAvatars',
  'followingConversationAvatarStack',
  'legacyUsernameColor',
] as const;

/** A stored message layout; anything but Compact (Bubble, or unknown) is Modern. */
export const readMessageLayout = (stored: unknown): MessageLayout =>
  stored === MessageLayout.Compact ? MessageLayout.Compact : MessageLayout.Modern;

export const getSettings = (): Settings => {
  const settings = localStorage.getItem(STORAGE_KEY);
  if (settings === null) return defaultSettings;
  const parsed = JSON.parse(settings) as Partial<Settings>;
  RETIRED_SETTINGS.forEach((key) => {
    delete (parsed as Record<string, unknown>)[key];
  });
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
    messageLayout: readMessageLayout(parsed.messageLayout),
    mediaAutoLoad,
    mediaAutoLoadDecided,
    imageCompression,
    // Rebuilt field by field rather than spread wholesale, so unknown keys in
    // the stored object are dropped — which is what strips `roomOverrides`
    // from a blob written before the move. The value is not lost: it is
    // snapshotted below and claimed once by
    // `makeRoomNotificationOverridesAtom`.
    notificationSettings: {
      ...DEFAULT_GLOBAL_NOTIFICATION_SETTINGS,
      defaults: {
        ...DEFAULT_GLOBAL_NOTIFICATION_SETTINGS.defaults,
        ...parsed.notificationSettings?.defaults,
      },
      specials: {
        ...DEFAULT_GLOBAL_NOTIFICATION_SETTINGS.specials,
        ...parsed.notificationSettings?.specials,
      },
      keywords: [
        ...(parsed.notificationSettings?.keywords ?? DEFAULT_GLOBAL_NOTIFICATION_SETTINGS.keywords),
      ],
      keywordMatchMode:
        parsed.notificationSettings?.keywordMatchMode === 'substring'
          ? ('substring' as const)
          : ('whole_word' as const),
    },
  };
};

type LegacyNotificationSettings = {
  // Unvalidated: this is whatever an older build (or a hand edit) left behind.
  roomOverrides?: unknown;
};

type LegacySettingsBlob = {
  notificationSettings?: LegacyNotificationSettings;
};

const readSettingsBlob = (): LegacySettingsBlob | undefined => {
  const settings = localStorage.getItem(STORAGE_KEY);
  if (settings === null) return undefined;
  try {
    return JSON.parse(settings) as LegacySettingsBlob;
  } catch {
    return undefined;
  }
};

/**
 * The legacy per-room overrides as they stood when this session started, read
 * once at import — right where the settings atom itself is seeded.
 *
 * It has to be a snapshot rather than a fresh read: `setSettings` rewrites the
 * whole blob from a `Settings` value that no longer carries the field, so the
 * first settings write of the session erases the legacy copy. Nothing orders
 * that write after `makeRoomNotificationOverridesAtom`, and a user who opens
 * Settings before the atom is built must not lose their room overrides.
 */
let legacyRoomNotificationOverrides: unknown =
  readSettingsBlob()?.notificationSettings?.roomOverrides;

/**
 * Take the per-room overrides written by builds that kept them inside this
 * device-wide blob. Deliberately unvalidated — the one caller,
 * `makeRoomNotificationOverridesAtom`, sanitizes what it gets.
 *
 * Claiming empties the snapshot, which is what makes the migration one-shot
 * for the *session* as well as for storage: the blob is shared by every
 * account on the device, so the second account to log in must not inherit the
 * first one's rooms.
 */
export const claimLegacyRoomNotificationOverrides = (): unknown => {
  const claimed = legacyRoomNotificationOverrides;
  legacyRoomNotificationOverrides = undefined;
  return claimed;
};

/**
 * Drop the legacy overrides from the stored blob, so the next account to log in
 * on this device does not inherit them. Rewrites storage directly: the settings
 * atom's own value never carried the field, so it has nothing to say here.
 */
export const clearLegacyRoomNotificationOverrides = (): void => {
  const blob = readSettingsBlob();
  if (blob?.notificationSettings?.roomOverrides === undefined) return;
  delete blob.notificationSettings.roomOverrides;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(blob));
};

export const setSettings = (settings: Settings) => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
};

// Follows changes made in the app's other tabs: a tab must never write back
// settings older than what another tab saved since, and the unread rules the
// backend applies for every tab come from whichever tab changed them last.
export const settingsAtom = atomWithLocalStorage<Settings>(
  STORAGE_KEY,
  () => getSettings(),
  (_key, settings) => setSettings(settings)
);
