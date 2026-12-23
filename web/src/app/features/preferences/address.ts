import type { Location } from 'react-router-dom';
import { PageId, RoomPageId, SettingId, isPage, isRoomPage, isSetting } from './catalogue';

/**
 * Where in the settings one is. They stand over the page of the client the
 * user came from, which stays as it is underneath, and are named in that
 * page's query, as Add Account is (`pages/auth/addAccountPath.ts`): every
 * page of the settings, and every row, has an address in every view.
 * Leaving takes the settings' part of the query out again.
 */
export type SettingsAddress = {
  /** The room or space whose settings these are; none for one's own. */
  room?: string;
  /** None on a phone's menu; the first page where the menu stands beside it. */
  page?: PageId | RoomPageId;
  /** The account whose pages show; none for the one open in the app. */
  account?: string;
  /** The pack of the room whose pictures show, by its state key, which may be empty. */
  pack?: string;
  /** The setting to bring into view and mark for a moment. */
  at?: SettingId;
  /** The page a link led here from, for "Back to ...". */
  from?: SettingsAddress;
};

const PAGE = 'settings';
const ROOM = 'settingsRoom';
const ACCOUNT = 'settingsAccount';
const PACK = 'settingsPack';
const AT = 'settingsAt';
const FROM = 'settingsFrom';
const ALL = [PAGE, ROOM, ACCOUNT, PACK, AT, FROM];

/** `settings` without a page, as on a phone's menu. */
const MENU = 'menu';

const write = (params: URLSearchParams, address: SettingsAddress): URLSearchParams => {
  ALL.forEach((name) => params.delete(name));
  params.set(PAGE, address.page ?? MENU);
  if (address.room) params.set(ROOM, address.room);
  if (address.account) params.set(ACCOUNT, address.account);
  if (address.pack !== undefined) params.set(PACK, address.pack);
  if (address.at) params.set(AT, address.at);
  if (address.from) {
    // One step back is all a page offers.
    const from = write(new URLSearchParams(), { ...address.from, from: undefined });
    params.set(FROM, from.toString());
  }
  return params;
};

const read = (params: URLSearchParams): SettingsAddress | undefined => {
  const name = params.get(PAGE);
  if (name === null) return undefined;
  const room = params.get(ROOM) || undefined;
  const at = params.get(AT);
  const from = params.get(FROM);
  const known = room ? isRoomPage(name) : isPage(name);
  return {
    room,
    // A page this version does not have opens the settings all the same.
    page: known ? (name as PageId | RoomPageId) : undefined,
    account: params.get(ACCOUNT) || undefined,
    pack: params.get(PACK) ?? undefined,
    at: at && isSetting(at) ? at : undefined,
    from: from ? read(new URLSearchParams(from)) : undefined,
  };
};

/** What of the settings the query shows, if it shows them. */
export const settingsAddress = (search: string): SettingsAddress | undefined =>
  read(new URLSearchParams(search));

const withSearch = (search: string): string => (search ? `?${search}` : '');

type PathParts = Pick<Location, 'pathname' | 'search' | 'hash'>;

/** The settings at `address` over the page at `location`. */
export const withSettings = (location: PathParts, address: SettingsAddress): string => {
  const params = write(new URLSearchParams(location.search), address);
  return `${location.pathname}${withSearch(params.toString())}${location.hash}`;
};

/** A query without the settings, unchanged when it does not show them. */
export const searchWithoutSettings = (search: string): string => {
  const params = new URLSearchParams(search);
  if (!params.has(PAGE)) return search;
  ALL.forEach((name) => params.delete(name));
  return withSearch(params.toString());
};

/** The page under the settings. */
export const withoutSettings = (location: PathParts): string =>
  `${location.pathname}${searchWithoutSettings(location.search)}${location.hash}`;
