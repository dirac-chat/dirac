import { Location, Path, matchPath } from 'react-router-dom';
import type { RoomSummary, SpaceNode } from '../../backend/protocol.gen';
import {
  getHomePath,
  getInboxInvitesPath,
  getInboxNotificationsPath,
  getSpaceLobbyPath,
  getSpacePath,
  getSpaceRoomPath,
  getDirectRoomPath,
  getHomeRoomPath,
  joinPathComponent,
} from '../pages/pathUtils';
import {
  EXPLORE_PATH,
  HOME_INVITES_PATH,
  HOME_NEW_CHAT_PATH,
  HOME_NOTIFICATIONS_PATH,
  HOME_PATH,
  HOME_ROOM_PATH,
  HOME_SEARCH_PATH,
  SPACE_ROOM_PATH,
} from '../pages/paths';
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
 *   in the space; otherwise its lobby. A space the account
 *   is no longer in opens Home. On a phone the space's room list, as today.
 * - `room`: the room, in the space it belongs to (as opening it from a
 *   notification does), or in Home. `eventId` jumps to an event, `threadId`
 *   opens a thread. A room the account is not in opens Home.
 * - `message`: the message a notification was for: the room at it, or its
 *   thread at it when it is a reply in one (`threadOfMessage`).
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
  | { kind: 'path'; path: string }
  | { kind: 'message'; roomId: string; eventId: string };

/** A destination whose address the account's own rooms and spaces give. */
export type AccountPlace = Exclude<AccountDestination, { kind: 'message' }>;

/**
 * How a switch ended.
 *
 * - `opened`: the account is the open one and shows `path`.
 * - `attention`: this sign-in's recovery dialog opened over the current view.
 * - `superseded`: a later switch, from any caller, took its place before it
 *   finished. Nothing of this one happened that the later one did not undo.
 * - `failed`: the account was not switched to: it is not on this device
 *   (`unknown`), it cannot be shown now (`unavailable`: a login in
 *   progress, or being removed), or the backend refused to remember the
 *   choice (`refused`). The open account and its address stay as they were.
 */
export type SwitchOutcome =
  | { status: 'opened'; account: string; path: string }
  | { status: 'attention' }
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

/** A part of an address as it reads; as it is written where it was typed wrong. */
export const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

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
  const roomId = roomOfIdOrAlias(view.rooms, safeDecode(roomIdOrAlias));
  if (!roomId || !joined(view.rooms.get(roomId))) return undefined;
  // The space itself, as its timeline in developer tools.
  if (roomId !== spaceId && !descendantsOf(view.spaces, spaceId).has(roomId)) return undefined;
  return joinPathComponent(saved);
};

/** The pages of Home that are no room. */
const HOME_PAGES = [
  HOME_SEARCH_PATH,
  HOME_NOTIFICATIONS_PATH,
  HOME_INVITES_PATH,
  HOME_NEW_CHAT_PATH,
  EXPLORE_PATH,
];

/**
 * The address Home had last in the account, when what it names is still
 * there: a room the account is in, or a page of Home that names no room.
 */
const lastPathInHome = (view: AccountView): string | undefined => {
  const saved = view.savedPath('home');
  if (!saved) return undefined;
  const { pathname } = saved;
  if (HOME_PAGES.some((page) => pathname.startsWith(page))) return joinPathComponent(saved);
  if (!pathname.startsWith(HOME_PATH)) return undefined;
  const roomIdOrAlias = matchPath(HOME_ROOM_PATH, pathname)?.params.roomIdOrAlias;
  if (!roomIdOrAlias) return joinPathComponent(saved);
  const roomId = roomOfIdOrAlias(view.rooms, safeDecode(roomIdOrAlias));
  return roomId && joined(view.rooms.get(roomId)) ? joinPathComponent(saved) : undefined;
};

/**
 * The address of a destination in an account, from that account's own data.
 * Pure: the caller makes sure `view` belongs to the account switched to.
 */
export const destinationPath = (view: AccountView, destination: AccountPlace): string => {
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
      // On a desktop the space's own page is its lobby: the address is
      // final, so no redirect of the router can lose whose it is.
      return (
        lastPathInSpace(view, spaceId, spacePath) ??
        getSpaceLobbyPath(aliasOrRoomId(view.rooms, spaceId))
      );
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
  signIn: string | undefined;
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

/**
 * The account a history entry is shown under, as kept in the entry itself:
 * in the router's state of an entry a switch made (`usr`), and in the
 * browser's state of every entry once it was shown.
 */
export type EntryOwner = { account: string; signIn: string | undefined };

/** Recovery for a particular slot and sign-in, opened from a client page. */
export type AccountRecovery = EntryOwner & { seq: number; slot: string; fromKey: string };
let accountRecovery: AccountRecovery | undefined;
const recoveryListeners = new Set<() => void>();

export const getAccountRecovery = (): AccountRecovery | undefined => accountRecovery;
export const subscribeAccountRecovery = (listener: () => void): (() => void) => {
  recoveryListeners.add(listener);
  return () => {
    recoveryListeners.delete(listener);
  };
};
export const setAccountRecovery = (next: AccountRecovery | undefined): void => {
  if (accountRecovery === next) return;
  accountRecovery = next;
  recoveryListeners.forEach((listener) => listener());
};

/** The router state of a switch's navigation: the account it opens. */
export type SwitchState = { diracAccount: string; diracSignIn?: string };

export const switchState = (account: string, signIn?: string): SwitchState =>
  signIn ? { diracAccount: account, diracSignIn: signIn } : { diracAccount: account };

const ownerOf = (state: unknown): EntryOwner | undefined => {
  const value = state as Partial<SwitchState> | null | undefined;
  if (!value || typeof value.diracAccount !== 'string') return undefined;
  return {
    account: value.diracAccount,
    signIn: typeof value.diracSignIn === 'string' ? value.diracSignIn : undefined,
  };
};

/** The account a switch's history entry opens, from the router's state. */
export const switchedAccount = (state: unknown): string | undefined => ownerOf(state)?.account;
export const switchedOwner = (state: unknown): EntryOwner | undefined => ownerOf(state);

/** The states given out for addresses put right, until each is open. */
const corrections = new WeakSet<object>();

/**
 * The router state of an address the app puts in place of the one that is
 * open, because it names the same page better: a room that is in a space by
 * now, say. The user went nowhere, and a switch on its way goes on. It counts
 * for that one navigation: the entry says nothing of it when it is opened again.
 */
export const putRightState = (): object => {
  const state = {};
  corrections.add(state);
  return state;
};

export const isPutRight = (state: unknown): boolean =>
  typeof state === 'object' && state !== null && corrections.has(state);

/** The switch that waits for its account, and the history entry it stands on. */
let waiting: { key: string; leave: () => void } | undefined;

/** Ends the switch that waits for its account: the user goes somewhere else. */
export const leaveSwitch = (): void => {
  const left = waiting;
  waiting = undefined;
  left?.leave();
};

type RouterState = {
  initialized: boolean;
  historyAction: string;
  location: Location;
  navigation: { location?: Location };
};
type FollowedRouter = {
  state: RouterState;
  subscribe: (listener: (state: RouterState) => void) => () => void;
};
let followed: FollowedRouter | undefined;

/**
 * Says that a switch waits for its account from now on: `leave` is called
 * once the user goes to another address, also one they come back from. The
 * result says that it waits no more.
 */
export const waitForSwitch = (leave: () => void): (() => void) => {
  // The address on its way, if there is one, was asked for before the switch.
  const at = followed?.state;
  const mine = { key: (at?.navigation.location ?? at?.location)?.key ?? '', leave };
  waiting = mine;
  return () => {
    if (waiting === mine) waiting = undefined;
  };
};

/**
 * Follows the addresses of a router for the switch that waits. An address put
 * right, with what a page of it leads on to, is where the switch stands then,
 * and so is the one a router starts at. Any other one is the user's.
 */
export const followForSwitch = (router: FollowedRouter): void => {
  followed = router;
  let started = router.state.initialized;
  let putRight = false;
  router.subscribe((state) => {
    const starts = !started;
    if (state.initialized) started = true;
    const next = state.navigation.location;
    const given: unknown = (next ?? state.location).state;
    // A page that leads on gives the next address a state of the router's own.
    const ledOn = !!(given as { _isRedirect?: unknown } | null | undefined)?._isRedirect;
    if (isPutRight(given)) putRight = true;
    else if (!ledOn) putRight = false;
    const { key } = next ?? state.location;
    if (waiting && waiting.key !== key && !starts && !putRight) leaveSwitch();
    if (next) return;
    // Back to an entry that was led on to once is no address put right.
    if (waiting && waiting.key !== key) {
      if (starts || state.historyAction !== 'POP') waiting.key = key;
      else leaveSwitch();
    }
    if (isPutRight(given)) corrections.delete(given as object);
    putRight = false;
  });
};

/**
 * Whether the browser's current history entry is the one the router shows
 * as `key`. The first entry of a page load has no key of its own
 * (`default`), and no key in the browser's state.
 */
export const isCurrentEntry = (key: string): boolean => {
  const state = window.history.state as { key?: unknown } | null;
  return key === 'default' ? !state || state.key === undefined : state?.key === key;
};

/** The account the browser's entry for `key` was shown under, if known. */
export const historyOwner = (key: string): EntryOwner | undefined =>
  isCurrentEntry(key) ? ownerOf(window.history.state) : undefined;

/**
 * Writes the account an entry is shown under into the browser's entry, so
 * that Back and Forward open it in that account, also after a reload and
 * for the tab's first entry. Entries the router or a dialog write later copy
 * or replace it; each is stamped again when it is shown.
 */
export const stampHistoryOwner = (key: string, owner: EntryOwner): void => {
  if (!isCurrentEntry(key)) return;
  const state = (window.history.state ?? {}) as Record<string, unknown>;
  const now = ownerOf(state);
  if (now?.account === owner.account && now.signIn === owner.signIn) return;
  window.history.replaceState({ ...state, ...switchState(owner.account, owner.signIn) }, '');
};

/** The last switch that failed, for the rail to say why. */
export type SwitchFailure = { seq: number; message: string };
let lastFailure: SwitchFailure | undefined;
let failureSeq = 0;
const failureListeners = new Set<() => void>();
export const getSwitchFailure = (): SwitchFailure | undefined => lastFailure;
export const subscribeSwitchFailure = (listener: () => void): (() => void) => {
  failureListeners.add(listener);
  return () => {
    failureListeners.delete(listener);
  };
};
export const reportSwitchFailure = (message: string | undefined): void => {
  if (message === undefined) {
    if (!lastFailure) return;
    lastFailure = undefined;
  } else {
    failureSeq += 1;
    lastFailure = { seq: failureSeq, message };
  }
  failureListeners.forEach((listener) => listener());
};
