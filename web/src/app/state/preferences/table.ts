import {
  SETTINGS,
  type MessageLevel,
  type SettingKey,
  type SettingsPart,
  type SpecialLevel,
} from '../../../backend/protocol.gen';
import { isServerName } from '../../utils/serverName';
import { isAndroid } from '../../utils/user-agent';
import { sameValue } from './same';
import { mibOf, sizeOf } from './sizes';
import type {
  CompressKind,
  DeviceSettingKey,
  SettingName,
  SettingValue,
  SettingValues,
} from './values';

/** The settings as the store before this one kept them: one flat object. */
export type OldStore = Record<string, unknown>;

export type Definition<T> = {
  /** The value while nothing says otherwise. */
  fallback: () => T;
  /** `raw` as a value this version knows, or undefined. */
  check: (raw: unknown) => T | undefined;
  /** What the old store says; undefined when it says nothing. */
  fromOld: (old: OldStore) => unknown;
  /** The old store with it. */
  toOld: (value: T, old: OldStore) => OldStore;
};

/** The longest text an account keeps in a setting. */
export const MAX_TEXT = 200;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The object at `name`, or an empty one. */
const inside = (old: OldStore, name: string): Record<string, unknown> => {
  const present = old[name];
  return isObject(present) ? present : {};
};

const at = (old: OldStore, ...path: string[]): unknown =>
  path.reduce<unknown>((value, name) => (isObject(value) ? value[name] : undefined), old);

/** A switch, and whether its old name said the opposite. */
const flag = (name: string, fallback: boolean, turned = false): Definition<boolean> => ({
  fallback: () => fallback,
  check: (raw) => (typeof raw === 'boolean' ? raw : undefined),
  fromOld: (old) => {
    const said = old[name];
    return typeof said === 'boolean' ? said !== turned : undefined;
  },
  toOld: (value, old) => ({ ...old, [name]: value !== turned }),
});

/** One of a few words, by what the old store called each. */
const choice = <T extends string>(
  name: string,
  words: Record<T, unknown>,
  fallback: () => NoInfer<T>
): Definition<T> => {
  const known = Object.keys(words) as T[];
  return {
    fallback,
    check: (raw) => known.find((word) => word === raw),
    fromOld: (old) => known.find((word) => words[word] === old[name]),
    toOld: (value, old) => ({ ...old, [name]: words[value] }),
  };
};

const same = <T extends string>(...words: T[]) =>
  Object.fromEntries(words.map((word) => [word, word])) as Record<T, T>;

const text = (name: string, fallback: string, empty: boolean): Definition<string> => {
  const check = (raw: unknown) =>
    typeof raw === 'string' && raw.length <= MAX_TEXT && (empty || raw !== '') ? raw : undefined;
  return {
    fallback: () => fallback,
    check,
    fromOld: (old) => check(old[name]),
    toOld: (value, old) => ({ ...old, [name]: value }),
  };
};

const whole = (name: string, fallback: number, least: number, most: number): Definition<number> => {
  const check = (raw: unknown) =>
    typeof raw === 'number' && Number.isInteger(raw) && raw >= least && raw <= most
      ? raw
      : undefined;
  return {
    fallback: () => fallback,
    check,
    fromOld: (old) => check(old[name]),
    toOld: (value, old) => ({ ...old, [name]: value }),
  };
};

// The themes by the names they have in the old store, where `index.html`
// reads them for the first paint. The last two are from earlier versions.
const LIGHT = 'light-theme';
const DARK = 'dark-theme';
const themeOf = (id: unknown): 'light' | 'dark' | undefined => {
  if (id === LIGHT || id === 'silver-theme') return 'light';
  if (id === DARK || id === 'butter-theme') return 'dark';
  return undefined;
};

const theme: Definition<SettingValue<'theme'>> = {
  fallback: () => 'system',
  check: (raw) => (raw === 'system' || raw === 'light' || raw === 'dark' ? raw : undefined),
  fromOld: (old) => {
    if (old.useSystemTheme === false) return themeOf(old.themeId) ?? 'light';
    const whenLight = themeOf(old.lightThemeId) ?? 'light';
    const whenDark = themeOf(old.darkThemeId) ?? 'dark';
    if (whenLight === whenDark) return whenLight;
    return old.useSystemTheme === true || old.lightThemeId || old.darkThemeId
      ? 'system'
      : undefined;
  },
  toOld: (value, old) => {
    if (value !== 'system') {
      return { ...old, useSystemTheme: false, themeId: value === 'dark' ? DARK : LIGHT };
    }
    const next: OldStore = { ...old, useSystemTheme: true };
    delete next.lightThemeId;
    delete next.darkThemeId;
    return next;
  },
};

const themeWhen = (name: string, fallback: 'light' | 'dark'): Definition<'light' | 'dark'> => ({
  fallback: () => fallback,
  check: (raw) => (raw === 'light' || raw === 'dark' ? raw : undefined),
  fromOld: (old) => themeOf(old[name]),
  toOld: (value, old) => ({ ...old, [name]: value === 'dark' ? DARK : LIGHT }),
});

const pictureRows: Definition<SettingValue<'pictureRows'>> = {
  fallback: () => 'row',
  check: (raw) => (raw === 'separate' || raw === 'row' || raw === 'wrapped' ? raw : undefined),
  fromOld: (old) => {
    if (old.compactImageAttachmentMessages === false) return 'separate';
    if (old.wrapCompactImageAttachmentMessages === true) return 'wrapped';
    return old.compactImageAttachmentMessages === true ? 'row' : undefined;
  },
  toOld: (value, old) =>
    value === 'separate'
      ? { ...old, compactImageAttachmentMessages: false }
      : {
          ...old,
          compactImageAttachmentMessages: true,
          wrapCompactImageAttachmentMessages: value === 'wrapped',
        },
};

/**
 * "nothing" is kept as "never", with what it holds back besides under a name
 * of its own: earlier versions take a word they do not know for "always".
 */
const mediaAutoLoad: Definition<SettingValue<'mediaAutoLoad'>> = {
  ...choice('mediaAutoLoad', same('always', 'unmetered', 'never', 'nothing'), () => 'always'),
  fromOld: ({ mediaAutoLoad: said, mediaAutoLoadProfiles: profiles }) => {
    if (said === true) return 'always';
    if (said === false || said === 'never') return profiles === false ? 'nothing' : 'never';
    return said === 'always' || said === 'unmetered' ? said : undefined;
  },
  toOld: (value, old) => {
    if (value === 'nothing') {
      return { ...old, mediaAutoLoad: 'never', mediaAutoLoadProfiles: false };
    }
    const next: OldStore = { ...old, mediaAutoLoad: value };
    delete next.mediaAutoLoadProfiles;
    return next;
  },
};

const mediaAutoLoadAnswered: Definition<boolean> = {
  ...flag('mediaAutoLoadDecided', false),
  // Media turned off while that was a switch was an answer.
  fromOld: (old) =>
    typeof old.mediaAutoLoadDecided === 'boolean'
      ? old.mediaAutoLoadDecided
      : old.mediaAutoLoad === false || undefined,
};

const bytes = (mib: unknown): number | undefined =>
  typeof mib === 'number' && mib > 0 && Number.isFinite(mib) ? sizeOf(mib) : undefined;

const isSize = (raw: unknown): raw is number =>
  typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0;

const compressKind = (kind: string, askAboveMib: number): Definition<CompressKind> => {
  const fallback = (): CompressKind => ({
    on: true,
    askAbove: sizeOf(askAboveMib),
    autoAbove: null,
  });
  return {
    fallback,
    check: (raw) => {
      if (!isObject(raw)) return undefined;
      const usual = fallback();
      return {
        on: typeof raw.on === 'boolean' ? raw.on : usual.on,
        askAbove: isSize(raw.askAbove) ? raw.askAbove : usual.askAbove,
        autoAbove: isSize(raw.autoAbove) ? raw.autoAbove : null,
      };
    },
    fromOld: (old) => {
      const said = at(old, 'imageCompression', 'categories', kind);
      return isObject(said)
        ? {
            on: said.enabled,
            askAbove: bytes(said.askAboveMib),
            autoAbove: bytes(said.autoAboveMib),
          }
        : undefined;
    },
    toOld: (value, old) => {
      const compression = inside(old, 'imageCompression');
      const kinds = inside(compression, 'categories');
      const next = {
        ...inside(kinds, kind),
        enabled: value.on,
        askAboveMib: mibOf(value.askAbove),
        autoAboveMib: value.autoAbove === null ? null : mibOf(value.autoAbove),
      };
      return {
        ...old,
        imageCompression: { ...compression, categories: { ...kinds, [kind]: next } },
      };
    },
  };
};

/** A definition whose value the old store kept inside one of its objects. */
const within = <T>(name: string, definition: Definition<T>): Definition<T> => ({
  ...definition,
  fromOld: (old) => {
    const said = old[name];
    return isObject(said) ? definition.fromOld(said) : undefined;
  },
  toOld: (value, old) => ({ ...old, [name]: definition.toOld(value, inside(old, name)) }),
});

const ORDINARY: Record<MessageLevel, string> = {
  notifyLoud: 'notify_loud',
  notifySilent: 'notify_silent',
  showUnread: 'show_unread',
  ignore: 'ignore',
};
const NAMING: Record<SpecialLevel, string> = {
  notifyLoud: 'notify_loud',
  notifySilent: 'notify_silent',
  showPing: 'show_ping',
  disable: 'disable',
};
const ordinary = (name: string, fallback: MessageLevel) =>
  within(
    'notificationSettings',
    within(
      'defaults',
      choice(name, ORDINARY, () => fallback)
    )
  );
const naming = (name: string, fallback: SpecialLevel) =>
  within(
    'notificationSettings',
    within(
      'specials',
      choice(name, NAMING, () => fallback)
    )
  );

/** A keyword as an account keeps it, or undefined. */
export const keywordOf = (raw: unknown): string | undefined => {
  const word = typeof raw === 'string' ? raw.trim() : '';
  return word !== '' && word.length <= MAX_TEXT ? word : undefined;
};

const keywords: Definition<string[]> = {
  fallback: () => [],
  check: (raw) =>
    Array.isArray(raw)
      ? Array.from(new Set(raw.map(keywordOf).filter((word) => word !== undefined)))
      : undefined,
  fromOld: (old) => at(old, 'notificationSettings', 'keywords'),
  toOld: (value, old) => ({
    ...old,
    notificationSettings: { ...inside(old, 'notificationSettings'), keywords: value },
  }),
};

/** What each account answered is kept under a name of its own (`oldPreviews.ts`). */
const encryptedPreviews: Definition<boolean> = {
  fallback: () => false,
  check: (raw) => (typeof raw === 'boolean' ? raw : undefined),
  fromOld: () => undefined,
  toOld: (_, old) => old,
};

/** The servers added to Explore Rooms, in the order they were added. */
const exploreServers: Definition<string[]> = {
  fallback: () => [],
  check: (raw) =>
    Array.isArray(raw)
      ? Array.from(new Set(raw.filter((one) => isServerName(one) && one.length <= MAX_TEXT)))
      : undefined,
  fromOld: (old) => old.exploreServers,
  toOld: (value, old) => ({ ...old, exploreServers: value }),
};

type Definitions = { [K in SettingName]: Definition<SettingValue<K>> };

/** Every setting once: a name the types have and this table has not does not compile. */
const definitions: Definitions = {
  theme,
  monochrome: flag('monochromeMode', false),
  clock24: flag('hour24Clock', false),
  dateFormat: text('dateFormatString', 'D MMM YYYY', false),
  markdown: flag('isMarkdown', true),
  mentionNames: flag('recentMentionsIncludeNames', false),
  messageLayout: choice('messageLayout', { modern: 0, compact: 1 }, () => 'modern'),
  messageSpacing: choice(
    'messageSpacing',
    same('0', '100', '200', '300', '400', '500'),
    () => '400'
  ),
  pictureNameColors: flag('pictureNameColors', false),
  showMembership: flag('hideMembershipEvents', true, true),
  showProfileChanges: flag('hideNickAvatarEvents', false, true),
  showDeleted: flag('showRedactedContent', false),
  linkPreviews: flag('urlPreview', true),
  pictureRows,
  pictureThumbnails: flag('timelineImageThumbnails', true),
  pictureShrink: flag('shrinkTimelineImages', true),
  pictureHoverFit: flag('hoverSwapTimelineImageFit', true),
  compress: within('imageCompression', flag('enabled', true)),
  'compress.quality': within(
    'imageCompression',
    choice('quality', same('smaller', 'balanced', 'higher'), () => 'balanced')
  ),
  'compress.askHuge': within('imageCompression', flag('resolutionRedFlag', true)),
  'compress.lossy': compressKind('lossy', 4),
  'compress.lossless': compressKind('lossless', 3.5),
  'compress.transparent': compressKind('transparent', 6),
  'compress.animated': compressKind('animated', 2),
  callOwnTile: flag('callOwnTile', true),
  callReactions: flag('callReactions', true),
  callWaitTimes: flag('callWaitTimes', false),
  callSounds: flag('callSounds', true),
  callBlur: flag('callBlur', false),

  askBeforeLinks: flag('confirmExternalLinks', true),

  'levels.dm': ordinary('dm', 'notifyLoud'),
  'levels.encryptedDm': ordinary('encrypted_dm', 'notifyLoud'),
  'levels.room': ordinary('room', 'showUnread'),
  'levels.encryptedRoom': ordinary('encrypted_room', 'showUnread'),
  'levels.userMention': naming('user_mention', 'notifyLoud'),
  'levels.displayName': naming('display_name', 'notifyLoud'),
  'levels.username': naming('username', 'notifyLoud'),
  'levels.roomMention': naming('room_mention', 'notifySilent'),
  'levels.atRoom': naming('at_room', 'notifySilent'),
  'levels.keyword': naming('keyword', 'notifySilent'),
  whoIsOnline: flag('showPresence', true),

  activity: flag('hideActivity', true, true),
  encryptedPreviews,
  keywordMatch: within(
    'notificationSettings',
    choice(
      'keywordMatchMode',
      { wholeWord: 'whole_word', substring: 'substring' },
      () => 'wholeWord'
    )
  ),
  keywords,
  exploreServers,

  zoom: whole('pageZoom', 100, 25, 500),
  mediaAutoLoad,
  mediaAutoLoadAnswered,
  notifyHere: flag('showNotifications', true),
  notifySound: flag('isNotificationSounds', true),
  notifyContent: flag('showNotificationContent', true),
  downloadNames: choice('downloadFilenameSuffix', same('off', 'generic', 'all'), () =>
    isAndroid() ? 'all' : 'generic'
  ),
  downloadPlace: choice('downloadSaveMode', same('ask', 'default'), () => 'ask'),
  timeZone: text('timeZone', '', true),
  enterForNewline: flag('enterForNewline', false),
  callSoundsVolume: whole('callSoundsVolume', 50, 0, 100),
  developerTools: flag('developerTools', false),
  showHiddenEvents: flag('showHiddenEvents', false),
  formattingToolbar: flag('editorToolbar', false),
  viewerGallery: flag('imageViewerThumbnailGallery', true),
  viewerInfo: flag('imageViewerInfoPanel', false),
  viewerExtraMetadata: flag('imageViewerAutoLoadExtraMetadata', false),
  memberColumn: flag('isPeopleDrawer', true),
  memberSort: whole('memberSortFilterIndex', 0, 0, 3),
  viewerInfoTab: choice(
    'imageViewerMetadataPanelTab',
    same('metadata', 'character-card', 'generation-metadata'),
    () => 'metadata'
  ),
  themeWhenLight: themeWhen('lightThemeId', 'light'),
  themeWhenDark: themeWhen('darkThemeId', 'dark'),
  themeOtherwise: themeWhen('themeId', 'light'),
  shrinkPackPictures: flag('optimizePackImages', true),
  shrinkAvatars: flag('optimizeAvatars', true),
  syncHiddenMedia: flag('syncHiddenMediaLists', true),
  syncRoomLevels: flag('syncRoomNotificationOverrides', true),
  indexEncryptedRooms: flag('encryptedSearchIndex', true),
};

export const definitionOf = <K extends SettingName>(name: K): Definition<SettingValue<K>> =>
  definitions[name];

export const SETTING_NAMES = Object.keys(definitions) as SettingName[];

export const isSettingName = (name: string): name is SettingName =>
  Object.prototype.hasOwnProperty.call(definitions, name);

/** The part of an account a setting is kept in; undefined for this device's own. */
export const partOf = (name: SettingName): SettingsPart | undefined => {
  if (name === 'keywords') return 'accountPrivate';
  if (name === 'exploreServers') return 'youPrivate';
  return name in SETTINGS ? SETTINGS[name as SettingKey].part : undefined;
};

/** The side a private setting is on while nobody can say what the user chose. */
export const carefulOf = (name: SettingName): boolean | undefined => {
  const entry: { part: SettingsPart; careful?: boolean } | undefined =
    name in SETTINGS ? SETTINGS[name as SettingKey] : undefined;
  return entry?.careful;
};

/**
 * `value` as an account keeps it: null for the default. A "No" to previews in
 * encrypted rooms is an answer, though it is the default: without it the
 * account is asked again.
 */
export const keptValue = (name: SettingName, value: unknown): unknown =>
  name !== 'encryptedPreviews' && sameValue(value, definitionOf(name).fallback()) ? null : value;

export const isDeviceSetting = (name: SettingName): name is DeviceSettingKey =>
  partOf(name) === undefined;

/** Whether a setting is each account's own. */
export const isAccountSetting = (name: SettingName): boolean => {
  const part = partOf(name);
  return part === 'account' || part === 'accountPrivate';
};

/** Names the old store kept once and nothing reads any more. */
const RETIRED = [
  'twitterEmoji',
  'roundAvatars',
  'followingConversationAvatarStack',
  'legacyUsernameColor',
];

/**
 * The old store's object as this version writes it: what earlier versions
 * left in another shape is put right, names this version does not know stay.
 */
export const tidyOld = (old: OldStore): OldStore => {
  let tidy = { ...old };
  RETIRED.forEach((name) => delete tidy[name]);
  const renew = <K extends SettingName>(name: K) => {
    const definition = definitionOf(name);
    const value = definition.check(definition.fromOld(old));
    if (value !== undefined) tidy = definition.toOld(value, tidy);
  };
  renew('mediaAutoLoad');
  renew('mediaAutoLoadAnswered');
  // Any other layout than these two was one that is gone.
  if ('messageLayout' in old && old.messageLayout !== 1) tidy.messageLayout = 0;
  // Rooms have a place of their own (`roomNotificationOverrides.ts`), which
  // took them over from what was read at the start.
  if ('roomOverrides' in inside(old, 'notificationSettings')) {
    const notifications = { ...inside(old, 'notificationSettings') };
    delete notifications.roomOverrides;
    tidy.notificationSettings = notifications;
  }
  return tidy;
};

export type { SettingValues };
