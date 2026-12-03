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

/** A user nobody has heard from is shown as offline. */
export const presenceOf = (state: PresenceState | undefined): Presence => {
  if (state === 'online') return Presence.Online;
  if (state === 'unavailable') return Presence.Unavailable;
  return Presence.Offline;
};

/**
 * What an answer about a user shows now: nothing for one the homeserver
 * gave none, and nothing for one that could not be asked again lately
 * (`stale`: the check failed, or the homeserver stopped answering), which
 * is no longer current.
 */
export const currentPresence = (
  item: Pick<BackendPresence, 'presence' | 'stale'> | undefined
): Presence | undefined =>
  item && item.presence !== 'unknown' && !item.stale ? presenceOf(item.presence) : undefined;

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
