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
import { SPACE_ROOM_PATH } from '../pages/paths';
import { getOrphanParents } from '../utils/room';
import { Rooms, aliasOrRoomId, roomIdForAlias, roomToParentsOf } from './rooms';

/**
 * Where a switch to an account opens. A destination names what to open, not
 * an address: the address is worked out from the target account's own rooms
 * and spaces, so it is right for that account whatever the open one has.
 *
 * - `home`: the account's Home.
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
 * The address of a destination in an account, from that account's own data.
 * Pure: the caller makes sure `view` belongs to the account switched to.
 */
export const destinationPath = (view: AccountView, destination: AccountDestination): string => {
  switch (destination.kind) {
    case 'home':
      return getHomePath();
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
