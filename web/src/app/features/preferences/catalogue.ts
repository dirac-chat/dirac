import { IconSrc, Icons } from 'folds';
import { backendRuns } from '../../host/ways';
import type { SettingName } from '../../state/preferences';
import { isMacOS } from '../../utils/user-agent';
import type { Platform } from './platform';
import { LEVEL_NAMES } from './store';

/**
 * Every setting once: its page, its section, its words. The pages draw their
 * rows from here and the search looks here, so neither can miss a setting
 * the other has.
 */

/**
 * Who a setting belongs to.
 * - `account`: one account, on every device it is signed in on.
 * - `you`: the person, the same for all accounts and on every device.
 * - `device`: this device alone.
 */
export type Layer = 'account' | 'you' | 'device';

export type PageId =
  | 'account'
  | 'notifications'
  | 'privacy'
  | 'devices'
  | 'emojis'
  | 'ownPack'
  | 'appearance'
  | 'messages'
  | 'media'
  | 'app'
  | 'storage'
  | 'indexedRooms'
  | 'developer'
  | 'about';

export type PageInfo = {
  id: PageId;
  name: string;
  icon: IconSrc;
  layer: Layer | 'none';
  /** A page of its own that a row of this other page opens; the menu has only that one. */
  under?: PageId;
};

export const PAGES: PageInfo[] = [
  { id: 'account', name: 'Account', icon: Icons.User, layer: 'account' },
  { id: 'notifications', name: 'Notifications', icon: Icons.Bell, layer: 'account' },
  { id: 'privacy', name: 'Privacy', icon: Icons.Eye, layer: 'account' },
  { id: 'devices', name: 'Devices & Encryption', icon: Icons.ShieldUser, layer: 'account' },
  { id: 'emojis', name: 'Emojis & Stickers', icon: Icons.Smile, layer: 'account' },
  { id: 'ownPack', name: 'Your Own Pack', icon: Icons.Smile, layer: 'account', under: 'emojis' },
  { id: 'appearance', name: 'Appearance', icon: Icons.Bulb, layer: 'you' },
  { id: 'messages', name: 'Messages', icon: Icons.Message, layer: 'you' },
  { id: 'media', name: 'Media', icon: Icons.Photo, layer: 'you' },
  { id: 'app', name: 'Desktop App', icon: Icons.Monitor, layer: 'device' },
  { id: 'storage', name: 'Storage', icon: Icons.Download, layer: 'device' },
  {
    id: 'indexedRooms',
    name: 'Indexed Rooms',
    icon: Icons.Search,
    layer: 'account',
    under: 'storage',
  },
  { id: 'developer', name: 'Developer Tools', icon: Icons.Terminal, layer: 'none' },
  { id: 'about', name: 'About', icon: Icons.Info, layer: 'none' },
];

export const pageInfo = (id: PageId): PageInfo => PAGES.find((page) => page.id === id) ?? PAGES[0];
export const isPage = (id: string): id is PageId => PAGES.some((page) => page.id === id);

/** The pages of a room's or space's settings; the first ones are only one's own. */
export const ROOM_PAGES = [
  'mine-notifications',
  'mine-media',
  'mine-rail',
  'overview',
  'access',
  'members',
  'permissions',
  'roles',
  'emojis',
  'advanced',
] as const;
export type RoomPageId = (typeof ROOM_PAGES)[number];
export const isRoomPage = (id: string): id is RoomPageId =>
  (ROOM_PAGES as readonly string[]).includes(id);

export type SettingInfo = {
  page: PageId;
  section: string;
  title: string;
  note?: string;
  /** More words it is found by, the names it had before among them. */
  words?: string;
  /** Only where it differs from its page's layer. */
  layer?: Layer;
  /** The settings of `state/preferences` behind it, where it is one of those. */
  of?: readonly SettingName[];
  on?: Platform[];
  /** Only in a tab of the web browser, not in the desktop app's own window. */
  inTab?: boolean;
};

const list = <T extends Record<string, SettingInfo>>(rows: T) => rows;

export const SETTINGS = list({
  // Account
  picture: { page: 'account', section: 'Profile', title: 'Picture', words: 'avatar photo profile' },
  banner: { page: 'account', section: 'Profile', title: 'Banner', words: 'cover header profile' },
  displayName: {
    page: 'account',
    section: 'Profile',
    title: 'Display name',
    words: 'nickname profile',
  },
  matrixId: {
    page: 'account',
    section: 'Profile',
    title: 'Matrix ID',
    words: 'username address handle',
  },
  email: {
    page: 'account',
    section: 'Profile',
    title: 'Email',
    words: 'contact information mail address',
  },
  logOut: {
    page: 'account',
    section: 'Leaving',
    title: 'Log out on this device',
    note: 'Removes the account and its messages from this device.',
    words: 'logout sign out',
  },
  deleteAccount: {
    page: 'account',
    section: 'Leaving',
    title: 'Delete account',
    note: 'Permanently deletes your account on your homeserver.',
    words: 'deactivate remove close',
  },

  // Notifications
  notifyHere: {
    page: 'notifications',
    section: 'On this device',
    title: 'Notifications',
    words: 'desktop notifications system push alerts turn off',
    layer: 'device',
  },
  notifyContent: {
    page: 'notifications',
    section: 'On this device',
    title: 'Show message content',
    note: 'Turn this off to hide message text in notifications.',
    words: 'message content preview hide lock screen',
    layer: 'device',
    // On iOS no notification says it.
    on: ['desktop', 'android', 'web', 'server'],
  },
  notifySound: {
    page: 'notifications',
    section: 'On this device',
    title: 'Play a sound',
    words: 'notification sound loud silent quiet',
    layer: 'device',
  },
  notifyTest: {
    page: 'notifications',
    section: 'On this device',
    title: 'Send a test notification',
    words: 'push check',
    layer: 'device',
    on: ['android', 'ios'],
  },
  notifyAccount: {
    page: 'notifications',
    section: 'On this device',
    title: 'Notify for this account',
    words: 'mute account silence only some accounts',
    layer: 'device',
  },
  levels: {
    page: 'notifications',
    section: 'What notifies you',
    title: 'What notifies you',
    words:
      'all messages 1-to-1 chats direct messages rooms encrypted special mention user id display name username @room loud silent unread ignore default levels',
    of: LEVEL_NAMES,
  },
  keywords: {
    page: 'notifications',
    section: 'Keywords',
    title: 'Keywords',
    words: 'keyword messages words highlight',
    of: ['keywords'],
  },
  keywordMatch: {
    page: 'notifications',
    section: 'Keywords',
    title: 'Match',
    words: 'keyword matching substring whole words inside',
    of: ['keywordMatch'],
  },
  ownRooms: {
    page: 'notifications',
    section: 'Rooms with their own setting',
    title: 'Rooms with their own setting',
    words: 'per-room overrides mute muted room',
  },
  emailNotify: {
    page: 'notifications',
    section: 'Email',
    title: 'Email me about messages I missed',
    words: 'email notification mail',
  },

  // Privacy
  activity: {
    page: 'privacy',
    section: 'What others see',
    title: 'Typing and read receipts',
    note: 'If you turn this off, you won’t see when others are typing either.',
    words: 'hide typing read receipts activity seen',
    of: ['activity'],
  },
  presence: {
    page: 'privacy',
    section: 'What you see',
    title: 'Who is online',
    note: 'Others still see when you are online.',
    words: 'show presence status active offline',
    of: ['whoIsOnline'],
  },
  encryptedPreviews: {
    page: 'privacy',
    section: 'Links in encrypted rooms',
    title: 'Preview links in encrypted rooms',
    note: 'Your homeserver sees the links it previews.',
    words: 'url preview encrypted room link previews',
    of: ['encryptedPreviews'],
  },
  people: {
    page: 'privacy',
    section: 'People',
    title: 'People you have blocked or quieted',
    words: 'blocked users ignore hidden media users block mentions blur messages',
  },
  hiddenRooms: {
    page: 'privacy',
    section: 'Rooms without media',
    title: 'Rooms where you hide media',
    words: 'block media room hidden allow',
  },

  // Devices & Encryption
  verified: {
    page: 'devices',
    section: 'Encryption',
    title: 'This device',
    words: 'device verification verify security',
  },
  recovery: {
    page: 'devices',
    section: 'Encryption',
    title: 'Recovery key',
    words: 'recovery reset key passphrase security set up',
  },
  backup: {
    page: 'devices',
    section: 'Encryption',
    title: 'Message key backup',
    words: 'encryption backup keys restore delete message backup',
  },
  keyFile: {
    page: 'devices',
    section: 'Encryption',
    title: 'Message keys as a file',
    words: 'local backup export import messages data',
  },
  deviceList: {
    page: 'devices',
    section: 'Signed-in devices',
    title: 'Signed-in devices',
    words: 'sessions others current rename log out verify dashboard',
  },
  linkDevice: {
    page: 'devices',
    section: 'Signed-in devices',
    title: 'Link a new device',
    note: 'With a QR code.',
    words: 'qr code add phone',
  },

  // Emojis & Stickers
  ownPack: {
    page: 'emojis',
    section: 'Your own',
    title: 'Your own emojis and stickers',
    words: 'personal pack upload',
  },
  packs: {
    page: 'emojis',
    section: 'From your rooms',
    title: 'Packs you can use everywhere',
    words: 'favorite packs global room packs',
  },

  // Appearance
  theme: {
    page: 'appearance',
    section: 'Theme',
    title: 'Theme',
    words: 'system theme light dark mode color',
    of: ['theme'],
  },
  monochrome: {
    page: 'appearance',
    section: 'Theme',
    title: 'Monochrome',
    words: 'monochrome mode grayscale',
    of: ['monochrome'],
  },
  zoom: {
    page: 'appearance',
    section: 'Size',
    title: 'Zoom',
    words: 'page zoom scale text size font bigger',
    layer: 'device',
  },
  layout: {
    page: 'appearance',
    section: 'Messages',
    title: 'Layout',
    words: 'message layout modern compact',
    of: ['messageLayout'],
  },
  spacing: {
    page: 'appearance',
    section: 'Messages',
    title: 'Space between messages',
    words: 'message spacing density',
    of: ['messageSpacing'],
  },
  nameColors: {
    page: 'appearance',
    section: 'Messages',
    title: 'Match name colors to profile pictures',
    note: 'People without a picture keep the color of their role.',
    words: 'name colors from profile pictures',
    of: ['pictureNameColors'],
  },
  clock: {
    page: 'appearance',
    section: 'Date and time',
    title: 'Clock',
    words: '24-hour time format 12 am pm',
    of: ['clock24'],
  },
  dates: {
    page: 'appearance',
    section: 'Date and time',
    title: 'Dates',
    words: 'date format custom pattern',
    of: ['dateFormat'],
  },
  timeZone: {
    page: 'appearance',
    section: 'Date and time',
    title: 'Time zone',
    words: 'timezone utc',
    layer: 'device',
    of: ['timeZone'],
  },

  // Messages
  enterKey: {
    page: 'messages',
    section: 'Writing',
    title: 'Enter key',
    words: 'enter for newline send ctrl command return',
    layer: 'device',
    of: ['enterForNewline'],
  },
  markdown: {
    page: 'messages',
    section: 'Writing',
    title: 'Format with Markdown',
    words: 'markdown formatting',
    of: ['markdown'],
  },
  joins: {
    page: 'messages',
    section: 'Shown in chats',
    title: 'People joining and leaving',
    words: 'hide membership change join leave',
    of: ['showMembership'],
  },
  profileChanges: {
    page: 'messages',
    section: 'Shown in chats',
    title: 'Changed names and pictures',
    words: 'hide profile change nick avatar',
    of: ['showProfileChanges'],
  },
  deleted: {
    page: 'messages',
    section: 'Shown in chats',
    title: 'Deleted messages and earlier versions of edited messages',
    note: 'Only while this device still has a copy.',
    words: 'show redacted content removed',
    of: ['showDeleted'],
  },
  previews: {
    page: 'messages',
    section: 'Links',
    title: 'Preview links',
    words: 'url preview',
    of: ['linkPreviews'],
  },
  askLinks: {
    page: 'messages',
    section: 'Links',
    title: 'Ask before opening a link',
    words: 'warn before opening links external confirm',
    on: ['desktop'],
    of: ['askBeforeLinks'],
  },

  // Media
  autoLoad: {
    page: 'media',
    section: 'Loading',
    title: 'Load pictures and videos automatically',
    words:
      'media auto load disable wi-fi mobile data metered profile avatars banners custom emoji stickers',
    layer: 'device',
  },
  thumbnails: {
    page: 'media',
    section: 'In chats',
    title: 'Load small versions first',
    words: 'use thumbnails for timeline images',
    of: ['pictureThumbnails'],
  },
  fit: {
    page: 'media',
    section: 'In chats',
    title: 'Pictures',
    words: 'shrink images to fit crop whole',
    of: ['pictureShrink'],
  },
  fitHover: {
    page: 'media',
    section: 'In chats',
    title: 'Switch while the pointer is on a picture',
    words: 'swap image fit on hover',
    of: ['pictureHoverFit'],
  },
  grouped: {
    page: 'media',
    section: 'In chats',
    title: 'Several pictures in a row',
    words: 'compact consecutive image attachments wrap compacted carousel',
    of: ['pictureRows'],
  },
  compress: {
    page: 'media',
    section: 'Sending',
    title: 'Compress large pictures',
    note: 'Dirac removes location data it recognizes from pictures and videos even when compression is off.',
    words: 'image compression compress upload location gps privacy',
    of: ['compress'],
  },
  compressQuality: {
    page: 'media',
    section: 'Sending',
    title: 'Quality',
    words: 'compression smaller balanced higher',
    of: ['compress.quality'],
  },
  compressKinds: {
    page: 'media',
    section: 'Sending',
    title: 'Compression thresholds',
    words: 'thresholds photos screenshots transparent animated gif ask automatic mib',
    of: ['compress.lossy', 'compress.lossless', 'compress.transparent', 'compress.animated'],
  },
  compressHuge: {
    page: 'media',
    section: 'Sending',
    title: 'Ask before compressing very large pictures',
    note: 'More than 8,000 pixels wide or tall, or over 24 megapixels. “Never” and automatic compression take priority.',
    words: 'very large resolutions',
    of: ['compress.askHuge'],
  },

  // The app on this device
  sync: {
    page: 'app',
    section: 'Your preferences',
    title: 'Sync preferences across devices',
    words: 'sync across devices preferences synced account',
  },
  tray: {
    page: 'app',
    section: 'Window',
    title: isMacOS() ? 'Keep running in the menu bar' : 'Keep running in the tray',
    words: 'close to tray menu bar quit',
    on: ['desktop'],
  },
  browserTabs: {
    page: 'app',
    section: 'Browser tabs',
    title: 'Open in browser',
    words: 'open in browser tabs sign out https port certificate',
    on: ['desktop'],
  },
  disconnect: {
    page: 'app',
    section: 'Browser tabs',
    title: 'Disconnect this browser',
    note: 'Your accounts stay signed in in the app.',
    words: 'sign out of the desktop app',
    on: ['desktop'],
    inTab: true,
  },
  proxy: {
    page: 'app',
    section: 'Network',
    title: 'Proxy',
    note: 'HTTP or SOCKS5. Calls do not go through it.',
    words: 'http proxy socks5 ip address tor',
    on: ['desktop'],
  },
  noCalls: {
    page: 'app',
    section: 'Network',
    title: 'Allow calls',
    note: 'Calls can show your IP address, even with a proxy.',
    words: 'disable calls webrtc ip',
    on: ['desktop'],
  },
  askWhere: {
    page: 'app',
    section: 'Downloads',
    title: 'Ask where to save',
    words: 'downloads save as folder',
    on: ['desktop'],
  },
  uniqueNames: {
    page: 'app',
    section: 'Downloads',
    title: 'Add a short code to file names',
    note: 'So that two files never have the same name.',
    words: 'unique download filenames suffix',
    on: ['desktop', 'ios', 'web', 'server'],
  },
  signOutServer: {
    page: 'app',
    section: 'This browser',
    title: 'Sign out of this Dirac server',
    note: 'Your accounts stay signed in on the server.',
    words: 'disconnect this browser server',
    on: ['server'],
  },
  install: {
    page: 'app',
    section: 'Install',
    title: 'Install Dirac',
    words: 'install app pwa home screen',
    on: ['web'],
  },

  // Storage
  used: {
    page: 'storage',
    section: 'On this device',
    title: 'Used by Dirac',
    words: 'data on this device space disk size',
  },
  clearCache: {
    page: 'storage',
    section: 'On this device',
    title: 'Clear cache and reload',
    note: 'Rooms, messages and media load again; keys and unsent messages stay.',
    words: 'clear cache & reload reset',
  },
  prefetch: {
    page: 'storage',
    section: 'Fetch ahead',
    title: 'Fetch pictures as they arrive',
    words: 'pre-fetch prefetch media',
    on: ['desktop', 'server'],
  },
  prefetchSpace: {
    page: 'storage',
    section: 'Fetch ahead',
    title: 'Storage for pictures',
    words: 'storage for pictures limit',
    on: ['desktop', 'server'],
  },
  prefetchLargest: {
    page: 'storage',
    section: 'Fetch ahead',
    title: 'Largest picture',
    words: 'picture limit size',
    on: ['desktop', 'server'],
  },
  prefetchVideos: {
    page: 'storage',
    section: 'Fetch ahead',
    title: 'Videos too',
    words: 'fetch videos largest video storage for videos',
    on: ['desktop', 'server'],
  },
  prefetchLimit: {
    page: 'storage',
    section: 'Fetch ahead',
    title: 'Network limit',
    words: 'network limit traffic per month day',
    on: ['desktop', 'server'],
  },
  prefetchPublic: {
    page: 'storage',
    section: 'Fetch ahead',
    title: 'Large public rooms too',
    note: 'Those with more than 200 members.',
    words: 'large public rooms',
    on: ['desktop', 'server'],
  },
  index: {
    page: 'storage',
    section: 'Searching encrypted rooms',
    title: 'Search index',
    note: 'Without an index here, encrypted messages cannot be searched.',
    words: 'search encrypted room search index indexed rooms',
  },

  // Rest
  updates: {
    page: 'about',
    section: 'Dirac',
    title: 'Updates',
    words: 'check for updates version',
    on: ['desktop'],
  },
  developer: {
    page: 'about',
    section: 'For developers',
    title: 'Developer tools',
    words: 'enable developer tools',
    of: ['developerTools'],
  },
  token: {
    page: 'developer',
    section: 'This account',
    title: 'Access token',
    words: 'copy access token',
  },
  diagnostics: {
    page: 'developer',
    section: 'This account',
    title: 'Diagnostics',
    words: 'copy diagnostics log report',
  },
  hiddenEvents: {
    page: 'developer',
    section: 'Chats',
    title: 'Show hidden events',
    words: 'show hidden events state',
    of: ['showHiddenEvents'],
  },
  accountData: {
    page: 'developer',
    section: 'Account data',
    title: 'Account data',
    words: 'global account data events',
  },
});

export type SettingId = keyof typeof SETTINGS;
export const isSetting = (id: string): id is SettingId => Object.keys(SETTINGS).includes(id);

export const settingInfo = (id: SettingId): SettingInfo => SETTINGS[id];
export const layerOf = (id: SettingId): Layer | 'none' =>
  settingInfo(id).layer ?? pageInfo(settingInfo(id).page).layer;

export const offeredOn = (id: SettingId, platform: Platform): boolean =>
  (settingInfo(id).on?.includes(platform) ?? true) &&
  (!settingInfo(id).inTab || backendRuns() === 'server');

/** The row that shows a stored setting; none for one that no page has. */
export const rowOf = (name: SettingName): SettingId | undefined =>
  (Object.keys(SETTINGS) as SettingId[]).find((id) => settingInfo(id).of?.includes(name));

export type Found = { id: SettingId; info: SettingInfo; score: number };

/** Every word typed must be found; the title counts most, then the rest. */
export const findSettings = (query: string, platform: Platform, developer: boolean): Found[] => {
  const asked = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (asked.length === 0) return [];
  const found: Found[] = [];
  (Object.keys(SETTINGS) as SettingId[]).forEach((id) => {
    const info = settingInfo(id);
    if (!offeredOn(id, platform) || (info.page === 'developer' && !developer)) return;
    const title = info.title.toLowerCase();
    const near = `${info.section} ${pageInfo(info.page).name}`.toLowerCase();
    const rest = `${info.words ?? ''} ${info.note ?? ''}`.toLowerCase();
    let score = 0;
    const all = asked.every((word) => {
      if (title.startsWith(word)) score += 6;
      else if (title.includes(word)) score += 4;
      else if (near.includes(word)) score += 2;
      else if (rest.includes(word)) score += 1;
      else return false;
      return true;
    });
    if (all) found.push({ id, info, score });
  });
  return found.sort((a, b) => b.score - a.score).slice(0, 12);
};
