import { PresenceState, UserPresence as BackendPresence } from '../../backend/protocol.gen';

export enum Presence {
  Online = 'online',
  Unavailable = 'unavailable',
  Offline = 'offline',
}

export type UserPresence = {
  presence: Presence;
  status?: string;
  active: boolean;
  lastActiveTs?: number;
};

/** Nothing for a user nothing is known of: that is not offline. */
export const presenceOf = (state: PresenceState | undefined): Presence | undefined => {
  if (state === 'online') return Presence.Online;
  if (state === 'unavailable') return Presence.Unavailable;
  return state === 'offline' ? Presence.Offline : undefined;
};

/**
 * What an answer about a user shows now: nothing for one the homeserver
 * gave none, and otherwise the last answer, also when it could not be asked
 * again lately (`stale`: a check failed, or the homeserver stopped
 * answering), as Dirac 1.9 showed the last presence its sync brought until a
 * newer one came.
 */
export const currentPresence = (
  item: Pick<BackendPresence, 'presence' | 'stale'> | undefined
): Presence | undefined => item && presenceOf(item.presence);

/**
 * What a member list shows of everyone answered for: an answer in `items`
 * replaces the one before it, and whoever has none there keeps theirs. The
 * streams close while the page is hidden and begin again empty, which says
 * nothing about anybody. A user answered for with nothing is in the map,
 * without a presence; one not answered for is not.
 */
export const keepPresence = (
  before: ReadonlyMap<string, Presence | undefined>,
  items: readonly Pick<BackendPresence, 'userId' | 'presence' | 'stale'>[]
): ReadonlyMap<string, Presence | undefined> =>
  new Map([...before, ...items.map((item) => [item.userId, currentPresence(item)] as const)]);

/**
 * The presence a member list groups by: the current one, except while the
 * list is held (the pointer is over it, or it scrolled a moment ago), when
 * it is the one it last grouped by, so that no row moves to another group
 * under the pointer. The badges show the current one all along.
 */
export const presenceForGrouping = <T>(current: T, held: boolean, lastGrouped: T | undefined): T =>
  held && lastGrouped !== undefined ? lastGrouped : current;

/**
 * Whether a profile shows a badge for this presence: as before, for
 * everyone the homeserver has presence for, but not for an offline user it
 * knows nothing more about (no last activity, no status message), which is
 * how a homeserver answers for a user who never had any.
 */
export const profileBadge = (presence: UserPresence | undefined): UserPresence | undefined =>
  presence && (presence.presence !== Presence.Offline || presence.lastActiveTs || presence.status)
    ? presence
    : undefined;
