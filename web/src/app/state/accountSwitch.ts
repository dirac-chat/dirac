import { Path, matchPath } from 'react-router-dom';
import type { RoomSummary, SpaceNode } from '../../backend/protocol.gen';
import {
  getHomePath,
  getInboxInvitesPath,
  getInboxNotificationsPath,
  getSpacePath,
  getSpaceRoomPath,
  getDirectRoomPath,
  getHomeRoomPath,
  joinPathComponent,
} from '../pages/pathUtils';
import { HOME_PATH, HOME_ROOM_PATH, SPACE_ROOM_PATH } from '../pages/paths';
import { getOrphanParents } from '../utils/room';
import { Rooms, aliasOrRoomId, roomIdForAlias, roomToParentsOf } from './rooms';

/**
 * Where a switch to an account opens. A destination names what to open, not
 * an address: the address is worked out from the target account's own rooms
 * and spaces, so it is right for that account whatever the open one has.
 *
 * - `home`: the account's Home, at the room last open there when it is
 *   still there (on a phone, Home's list).
 * - `space`: the space, at the room last open in it when that room is still
 *   in the space; otherwise the space itself (its lobby). A space the account
 *   is no longer in opens Home. On a phone the space's room list, as today.
 * - `room`: the room, in the space it belongs to (as opening it from a
 *   notification does), or in Home. `eventId` jumps to an event, `threadId`
 *   opens a thread. A room the account is not in opens Home.
 * - `notifications`, `invites`: those views of the account.
 * - `path`: a page of the client that names nothing of another account, as
 *   creating a space, joining by address or exploring do.
 */
export type AccountDestination =
  | { kind: 'home' }
  | { kind: 'space'; spaceId: string }
  | { kind: 'room'; roomId: string; eventId?: string; threadId?: string }
  | { kind: 'notifications' }
  | { kind: 'invites' }
  | { kind: 'path'; path: string };

/**
 * How a switch ended.
 *
 * - `opened`: the account is the open one and shows `path`.
 * - `superseded`: a later switch, from any caller, took its place before it
 *   finished. Nothing of this one happened that the later one did not undo.
 * - `failed`: the account was not switched to: it is not on this device
 *   (`unknown`), it cannot be shown now (`unavailable`: a login in
 *   progress, or being removed), or the backend refused to remember the
 *   choice (`refused`). The open account and its address stay as they were.
 */
export type SwitchOutcome =
  | { status: 'opened'; account: string; path: string }
  | { status: 'superseded' }
  | { status: 'failed'; reason: 'unknown' | 'unavailable' | 'refused'; message: string };

/** What the address of a destination is worked out from, for one account. */
export type AccountView = {
  rooms: Rooms;
  spaces: readonly SpaceNode[];
  /** The address the account last had open under a space or nav section. */
  savedPath: (navId: string) => Path | undefined;
  /** The phone layout: a space opens its room list, not its last room. */
  mobile: boolean;
};

const joined = (room: RoomSummary | undefined): room is RoomSummary =>
  !!room && room.membership === 'joined';

/** The room an address names by ID or alias, among the account's rooms. */
const roomOfIdOrAlias = (rooms: Rooms, idOrAlias: string): string | undefined =>
  idOrAlias.startsWith('#') ? roomIdForAlias(rooms, idOrAlias) : idOrAlias;

const withThread = (path: string, threadId?: string): string => {
  if (!threadId) return path;
  const search = new URLSearchParams();
  search.set('thread', threadId);
  return `${path}?${search.toString()}`;
};

/** Every space below `spaceId`, and the rooms in them. */
const descendantsOf = (spaces: readonly SpaceNode[], spaceId: string): Set<string> => {
  const children = new Map(spaces.map((node) => [node.roomId, node.children]));
  const seen = new Set<string>();
  const walk = (id: string) => {
    children.get(id)?.forEach((child) => {
      if (seen.has(child.roomId)) return;
      seen.add(child.roomId);
      walk(child.roomId);
    });
  };
  walk(spaceId);
  return seen;
};

/**
 * The address the last room open in a space had, when that room is still a
 * joined room of the space. A saved address under the space that names no
 * room (its lobby, its search) is kept as it is.
 */
const lastPathInSpace = (view: AccountView, spaceId: string, spacePath: string) => {
  const saved = view.savedPath(spaceId);
  if (!saved || !saved.pathname.startsWith(spacePath)) return undefined;
  const match = matchPath(SPACE_ROOM_PATH, saved.pathname);
  const roomIdOrAlias = match?.params.roomIdOrAlias;
  // A page of the space that is not a room, as the lobby.
  if (!roomIdOrAlias || ['lobby', 'search'].includes(roomIdOrAlias)) {
    return joinPathComponent(saved);
  }
  const roomId = roomOfIdOrAlias(view.rooms, decodeURIComponent(roomIdOrAlias));
  if (!roomId || !joined(view.rooms.get(roomId))) return undefined;
  // The space itself, as its timeline in developer tools.
  if (roomId !== spaceId && !descendantsOf(view.spaces, spaceId).has(roomId)) return undefined;
  return joinPathComponent(saved);
};

/**
 * The address Home had last in the account, when what it names is still
 * there: a room the account is in, or a page of Home that names no room.
 */
const lastPathInHome = (view: AccountView): string | undefined => {
  const saved = view.savedPath('home');
  if (!saved || !saved.pathname.startsWith(HOME_PATH)) return undefined;
  const roomIdOrAlias = matchPath(HOME_ROOM_PATH, saved.pathname)?.params.roomIdOrAlias;
  if (!roomIdOrAlias || ['create', 'join', 'search'].includes(roomIdOrAlias)) {
    return joinPathComponent(saved);
  }
  const roomId = roomOfIdOrAlias(view.rooms, decodeURIComponent(roomIdOrAlias));
  return roomId && joined(view.rooms.get(roomId)) ? joinPathComponent(saved) : undefined;
};

/**
 * The address of a destination in an account, from that account's own data.
 * Pure: the caller makes sure `view` belongs to the account switched to.
 */
export const destinationPath = (view: AccountView, destination: AccountDestination): string => {
  switch (destination.kind) {
    case 'home':
      // As Home's own tile: at the room last open there, on a phone its list.
      return (!view.mobile && lastPathInHome(view)) || getHomePath();
    case 'notifications':
      return getInboxNotificationsPath();
    case 'invites':
      return getInboxInvitesPath();
    case 'path':
      return destination.path;
    case 'space': {
      const { spaceId } = destination;
      if (!joined(view.rooms.get(spaceId))) return getHomePath();
      const spacePath = getSpacePath(aliasOrRoomId(view.rooms, spaceId));
      if (view.mobile) return spacePath;
      return lastPathInSpace(view, spaceId, spacePath) ?? spacePath;
    }
    case 'room': {
      const { roomId, eventId, threadId } = destination;
      const room = view.rooms.get(roomId);
      if (!joined(room)) return getHomePath();
      const idOrAlias = aliasOrRoomId(view.rooms, roomId);
      const roomToParents = roomToParentsOf(
        view.spaces.filter((node) => joined(view.rooms.get(node.roomId)))
      );
      const roots = getOrphanParents(roomToParents, roomId);
      const parents = roots.length > 0 ? roots : [...(roomToParents.get(roomId) ?? [])];
      if (parents.length > 0) {
        // Of several, the one first by ID: the same choice every time.
        const space = [...parents].sort()[0];
        return withThread(
          getSpaceRoomPath(aliasOrRoomId(view.rooms, space), idOrAlias, eventId),
          threadId
        );
      }
      if (room.isDirect) return withThread(getDirectRoomPath(idOrAlias, eventId), threadId);
      return withThread(getHomeRoomPath(idOrAlias, eventId), threadId);
    }
    default:
      return getHomePath();
  }
};

/**
 * A switch to another account on its way to the screen: the switch action
 * has the account ready and navigates to `path`; the client shows the
 * account from the first render at that address, never before it.
 */
export type PendingSwitch = {
  seq: number;
  account: string;
  path: string;
  /** The key of the history entry the switch started on. */
  fromKey: string;
  /** Called once the account is on the screen, or the switch was dropped. */
  settle: (shown: boolean) => void;
};

let pendingSwitch: PendingSwitch | undefined;
const pendingListeners = new Set<() => void>();

export const getPendingSwitch = (): PendingSwitch | undefined => pendingSwitch;

export const subscribePendingSwitch = (listener: () => void): (() => void) => {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
};

const setPendingSwitch = (next: PendingSwitch | undefined) => {
  if (pendingSwitch === next) return;
  pendingSwitch = next;
  pendingListeners.forEach((listener) => listener());
};

export const startPendingSwitch = (next: PendingSwitch): void => {
  pendingSwitch?.settle(false);
  setPendingSwitch(next);
};

/** Ends the pending switch `seq`, if it still is the pending one. */
export const endPendingSwitch = (seq: number, shown: boolean): void => {
  if (pendingSwitch?.seq !== seq) return;
  const ended = pendingSwitch;
  setPendingSwitch(undefined);
  ended.settle(shown);
};

/** Drops whatever switch is pending: a newer one takes its place. */
export const dropPendingSwitch = (): void => {
  if (pendingSwitch) endPendingSwitch(pendingSwitch.seq, false);
};

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** Whether two client addresses are the same, whatever their percent-encoding. */
export const samePath = (a: string, b: string): boolean => {
  const norm = (path: string) => {
    const [pathname] = path.split(/[?#]/, 1);
    const rest = path.slice(pathname.length);
    const trimmed = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
    return safeDecode(trimmed) + safeDecode(rest);
  };
  return norm(a) === norm(b);
};

/** The history state of a switch's navigation: the account it opens. */
export type SwitchState = { diracAccount: string };

export const switchState = (account: string): SwitchState => ({ diracAccount: account });

/** The account a history entry made by a switch opens, if it is one. */
export const switchedAccount = (state: unknown): string | undefined => {
  const account = (state as Partial<SwitchState> | null | undefined)?.diracAccount;
  return typeof account === 'string' ? account : undefined;
};

const ENTRY_ACCOUNTS_KEY = 'dirac-history-accounts';
const ENTRY_ACCOUNTS_MAX = 300;

const readEntryAccounts = (): Array<[string, string]> => {
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(ENTRY_ACCOUNTS_KEY) ?? '[]');
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
};

let entryAccounts: Map<string, string> | undefined;

/**
 * Which account a history entry of this tab was shown under, so that Back
 * and Forward across a switch open each address in its own account. Kept
 * for the tab's session, as the history itself is.
 */
export const entryAccount = (key: string): string | undefined => {
  entryAccounts ??= new Map(readEntryAccounts());
  return entryAccounts.get(key);
};

export const rememberEntryAccount = (key: string, account: string): void => {
  // The first entry of a page load has no key of its own.
  if (key === 'default') return;
  entryAccounts ??= new Map(readEntryAccounts());
  if (entryAccounts.get(key) === account) return;
  entryAccounts.delete(key);
  entryAccounts.set(key, account);
  while (entryAccounts.size > ENTRY_ACCOUNTS_MAX) {
    const oldest = entryAccounts.keys().next().value;
    if (oldest === undefined) break;
    entryAccounts.delete(oldest);
  }
  try {
    window.sessionStorage.setItem(ENTRY_ACCOUNTS_KEY, JSON.stringify([...entryAccounts]));
  } catch {
    // Without session storage, Back keeps the open account.
  }
};
