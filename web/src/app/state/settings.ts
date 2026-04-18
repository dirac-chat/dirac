import { atom } from 'jotai';
import { DEFAULT_NOTIFICATION_SETTINGS } from '../notifications/settings';
import { NotificationSettings } from '../notifications/types';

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

  showNotifications: boolean;
  isNotificationSounds: boolean;
  notificationSettings: NotificationSettings;
  confirmExternalLinks: boolean;

  encryptedSearchIndex: boolean;

  hour24Clock: boolean;
  dateFormatString: string;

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
  followingConversationAvatarStack: false,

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

  showNotifications: true,
  isNotificationSounds: true,
  notificationSettings: DEFAULT_NOTIFICATION_SETTINGS,
  confirmExternalLinks: true,

  encryptedSearchIndex: true,

  hour24Clock: false,
  dateFormatString: 'D MMM YYYY',

  developerTools: false,
};

export const getSettings = () => {
  const settings = localStorage.getItem(STORAGE_KEY);
  if (settings === null) return defaultSettings;
  const parsed = JSON.parse(settings) as Settings;
  return {
    ...defaultSettings,
    ...parsed,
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
      keywords: [...(parsed.notificationSettings?.keywords ?? DEFAULT_NOTIFICATION_SETTINGS.keywords)],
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
