import { atom, type WritableAtom } from 'jotai';
import type { GlobalNotificationSettings } from '../notifications/types';
import { settings } from './preferences';
import { readOldStore } from './preferences/oldStore';
import { sameValue } from './preferences/same';
import { SETTING_NAMES, definitionOf, type OldStore } from './preferences/table';
import type { SettingName, SettingValues } from './preferences/values';

// The settings under the names and in the shape they had before
// `preferences`, for what still uses those. It goes with the last of them;
// nothing new uses it.

export type DateFormat =
  | 'D MMM YYYY'
  | 'DD/MM/YYYY'
  | 'MM/DD/YYYY'
  | 'YYYY/MM/DD'
  | 'YYYY-MM-DD'
  | '';
export type MessageSpacing = SettingValues['messageSpacing'];
export type MediaAutoLoadMode = SettingValues['mediaAutoLoad'];
export type ImageViewerMetadataPanelTab = SettingValues['viewerInfoTab'];
export enum MessageLayout {
  Modern = 0,
  Compact = 1,
}

type CompressionCategory = {
  enabled: boolean;
  askAboveMib: number;
  autoAboveMib: number | null;
};

export type Settings = {
  useSystemTheme: boolean;
  themeId: string;
  lightThemeId: string;
  darkThemeId: string;
  monochromeMode: boolean;
  pageZoom: number;
  hour24Clock: boolean;
  dateFormatString: string;
  timeZone: string;
  isMarkdown: boolean;
  editorToolbar: boolean;
  enterForNewline: boolean;
  hideActivity: boolean;
  showPresence: boolean;
  isPeopleDrawer: boolean;
  memberSortFilterIndex: number;
  messageLayout: MessageLayout;
  messageSpacing: MessageSpacing;
  pictureNameColors: boolean;
  hideMembershipEvents: boolean;
  hideNickAvatarEvents: boolean;
  showHiddenEvents: boolean;
  showRedactedContent: boolean;
  mediaAutoLoad: Exclude<MediaAutoLoadMode, 'nothing'>;
  /** False with "never", where pictures of people and rooms do not load either. */
  mediaAutoLoadProfiles?: false;
  mediaAutoLoadDecided: boolean;
  urlPreview: boolean;
  compactImageAttachmentMessages: boolean;
  wrapCompactImageAttachmentMessages: boolean;
  timelineImageThumbnails: boolean;
  shrinkTimelineImages: boolean;
  hoverSwapTimelineImageFit: boolean;
  imageViewerThumbnailGallery: boolean;
  imageViewerInfoPanel: boolean;
  imageViewerMetadataPanelTab: ImageViewerMetadataPanelTab;
  imageViewerAutoLoadExtraMetadata: boolean;
  downloadFilenameSuffix: SettingValues['downloadNames'];
  downloadSaveMode: SettingValues['downloadPlace'];
  showNotifications: boolean;
  isNotificationSounds: boolean;
  showNotificationContent: boolean;
  notificationSettings: GlobalNotificationSettings;
  confirmExternalLinks: boolean;
  encryptedSearchIndex: boolean;
  recentMentionsIncludeNames: boolean;
  syncHiddenMediaLists: boolean;
  syncRoomNotificationOverrides: boolean;
  developerTools: boolean;
  imageCompression: {
    enabled: boolean;
    quality: SettingValues['compress.quality'];
    resolutionRedFlag: boolean;
    categories: Record<'lossy' | 'lossless' | 'transparent' | 'animated', CompressionCategory>;
  };
  optimizePackImages: boolean;
  optimizeAvatars: boolean;
};

let last: OldStore = {};
let lastOf = -1;

/** Everything in the old shape; what is equal to before is the same object. */
export const getSettings = (): Settings => {
  if (lastOf === settings.changes) return last as Settings;
  const put = <K extends SettingName>(old: OldStore, name: K) =>
    definitionOf(name).toOld(settings.get(name), old);
  const now = SETTING_NAMES.reduce<OldStore>(put, {});
  // How rows wrapped is remembered while there are none.
  now.wrapCompactImageAttachmentMessages ??=
    readOldStore().old.wrapCompactImageAttachmentMessages === true;
  Object.keys(now).forEach((name) => {
    if (sameValue(now[name], last[name])) now[name] = last[name];
  });
  lastOf = settings.changes;
  if (!sameValue(now, last)) last = now;
  return last as Settings;
};

export const setSettings = (next: Settings): void => {
  const old = next as unknown as OldStore;
  const said = <K extends SettingName>(name: K) => {
    const definition = definitionOf(name);
    return [name, definition.check(definition.fromOld(old)) ?? settings.get(name)] as const;
  };
  settings.setAll(
    Object.fromEntries(
      SETTING_NAMES.map(said).filter(([name, value]) => !sameValue(value, settings.get(name)))
    )
  );
};

const heard = atom(0);
heard.onMount = (set) => {
  const hear = () => set((count) => count + 1);
  hear();
  const stops = SETTING_NAMES.map((name) => settings.subscribe(name, hear));
  return () => stops.forEach((stop) => stop());
};

export const settingsAtom: WritableAtom<Settings, [Settings], void> = atom(
  (get) => {
    get(heard);
    return getSettings();
  },
  (_, set, next: Settings) => {
    setSettings(next);
    set(heard, (count) => count + 1);
  }
);
