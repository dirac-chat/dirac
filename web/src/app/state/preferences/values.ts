import type {
  KeywordMatch,
  MessageLevel,
  SettingKey,
  SpecialLevel,
} from '../../../backend/protocol.gen';

/** One kind of picture: whether, and from which size in bytes, it is compressed. */
export type CompressKind = {
  on: boolean;
  /** Larger ones are asked about. */
  askAbove: number;
  /** Larger ones are compressed without asking; null for never. */
  autoAbove: number | null;
};

/** The value of every setting that is kept in an account. */
type AccountValues = {
  theme: 'system' | 'light' | 'dark';
  monochrome: boolean;
  clock24: boolean;
  dateFormat: string;
  markdown: boolean;
  mentionNames: boolean;
  messageLayout: 'modern' | 'compact';
  messageSpacing: '0' | '100' | '200' | '300' | '400' | '500';
  pictureNameColors: boolean;
  showMembership: boolean;
  showProfileChanges: boolean;
  showDeleted: boolean;
  linkPreviews: boolean;
  pictureRows: 'separate' | 'row' | 'wrapped';
  pictureThumbnails: boolean;
  pictureShrink: boolean;
  pictureHoverFit: boolean;
  compress: boolean;
  'compress.quality': 'smaller' | 'balanced' | 'higher';
  'compress.askHuge': boolean;
  'compress.lossy': CompressKind;
  'compress.lossless': CompressKind;
  'compress.transparent': CompressKind;
  'compress.animated': CompressKind;
  callOwnTile: boolean;
  callReactions: boolean;
  callWaitTimes: boolean;
  callSounds: boolean;
  callBlur: boolean;
  askBeforeLinks: boolean;
  'levels.dm': MessageLevel;
  'levels.encryptedDm': MessageLevel;
  'levels.room': MessageLevel;
  'levels.encryptedRoom': MessageLevel;
  'levels.userMention': SpecialLevel;
  'levels.displayName': SpecialLevel;
  'levels.username': SpecialLevel;
  'levels.roomMention': SpecialLevel;
  'levels.atRoom': SpecialLevel;
  'levels.keyword': SpecialLevel;
  whoIsOnline: boolean;
  activity: boolean;
  encryptedPreviews: boolean;
  keywordMatch: KeywordMatch;
};

/**
 * What stays on this device, never in an account: what depends on the machine
 * or the place, and how a view was left.
 */
type DeviceValues = {
  /** Percent. */
  zoom: number;
  /**
   * What loads without a press: all; all on Wi-Fi; none in messages; not even
   * the pictures of people and rooms and custom emoji (`../pictureLoading`).
   */
  mediaAutoLoad: 'always' | 'unmetered' | 'never' | 'nothing';
  /** Whether the question about it on the first start was answered. */
  mediaAutoLoadAnswered: boolean;
  notifyHere: boolean;
  notifySound: boolean;
  notifyContent: boolean;
  downloadNames: 'off' | 'generic' | 'all';
  downloadPlace: 'ask' | 'default';
  /** An IANA name; empty for the system's. */
  timeZone: string;
  enterForNewline: boolean;
  /** Of the sounds in a call for hands and reactions. Percent. */
  callSoundsVolume: number;
  developerTools: boolean;
  showHiddenEvents: boolean;
  /** As last left. */
  formattingToolbar: boolean;
  memberColumn: boolean;
  memberSort: number;
  viewerGallery: boolean;
  viewerInfo: boolean;
  viewerInfoTab: 'metadata' | 'character-card' | 'generation-metadata';
  /** Whether the viewer looks for character cards and generation data by itself. */
  viewerExtraMetadata: boolean;
  /** Leave with the pages that still show them. */
  themeWhenLight: 'light' | 'dark';
  themeWhenDark: 'light' | 'dark';
  /** The theme last chosen by itself, also while the system's is followed. */
  themeOtherwise: 'light' | 'dark';
  shrinkPackPictures: boolean;
  shrinkAvatars: boolean;
  syncHiddenMedia: boolean;
  syncRoomLevels: boolean;
  /** An old choice, for accounts that have none of their own yet. */
  indexEncryptedRooms: boolean;
};

export type DeviceSettingKey = keyof DeviceValues;

/**
 * Every setting by name, with its value. `keywords` and `exploreServers`
 * stand for lists of which an account has an entry for each item.
 */
export type SettingValues = {
  // A key of the backend's table without a type here does not compile.
  [K in SettingKey]: AccountValues[K];
} & { keywords: string[]; exploreServers: string[] } & DeviceValues;

export type SettingName = keyof SettingValues;
export type SettingValue<K extends SettingName> = SettingValues[K];
