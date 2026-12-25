/**
 * The content of a room's `m.room.power_levels` as the room has it: anything
 * may be missing from it, and anything may stand in it.
 */
export type IPowerLevels = {
  users_default?: number;
  state_default?: number;
  events_default?: number;
  historical?: number;
  invite?: number;
  redact?: number;
  kick?: number;
  ban?: number;
  events?: Record<string, number>;
  users?: Record<string, number>;
  notifications?: Record<string, number>;
};

export type PowerLevelActions = 'invite' | 'redact' | 'kick' | 'ban' | 'historical';

/**
 * One place of the levels. Without a key it is the default for people, for
 * states, or, where neither is named, for messages.
 */
export type PermissionLocation =
  | { user: true; key?: string }
  | { action: true; key: PowerLevelActions }
  | { notification: true; key: 'room' }
  | { state?: true; key?: string };

const WHOLE_NUMBER = /^\s*[+-]?\d+\s*$/;

/**
 * The level a value stands for, if it stands for one. Rooms before version 10
 * may have their levels as text, and homeservers read them so.
 */
export const levelIn = (value: unknown): number | undefined => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string' || !WHOLE_NUMBER.test(value)) return undefined;
  const level = Number(value);
  return Number.isSafeInteger(level) ? level : undefined;
};

type Named = 'users' | 'events' | 'notifications';
type Field = Exclude<keyof IPowerLevels, Named>;

/** What holds where the room writes nothing. */
const UNWRITTEN: Record<Field, number> = {
  users_default: 0,
  events_default: 0,
  state_default: 50,
  invite: 0,
  historical: 0,
  redact: 50,
  kick: 50,
  ban: 50,
};
const UNWRITTEN_NOTIFICATION = 50;

const isList = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const fieldOf = (levels: IPowerLevels, field: Field): number =>
  levelIn(levels[field]) ?? UNWRITTEN[field];

const namedIn = (levels: IPowerLevels, list: Named, key: string | undefined) => {
  const names: unknown = levels[list];
  return key && isList(names) ? levelIn(names[key]) : undefined;
};

/** The level somebody has, or that something needs, as the homeserver counts it. */
export const readPowerLevel = {
  user: (levels: IPowerLevels, userId: string | undefined): number =>
    namedIn(levels, 'users', userId) ?? fieldOf(levels, 'users_default'),
  event: (levels: IPowerLevels, type: string | undefined): number =>
    namedIn(levels, 'events', type) ?? fieldOf(levels, 'events_default'),
  state: (levels: IPowerLevels, type: string | undefined): number =>
    namedIn(levels, 'events', type) ?? fieldOf(levels, 'state_default'),
  action: (levels: IPowerLevels, action: PowerLevelActions): number => fieldOf(levels, action),
  notification: (levels: IPowerLevels, key: 'room'): number =>
    namedIn(levels, 'notifications', key) ?? UNWRITTEN_NOTIFICATION,
};

export const getPermissionPower = (levels: IPowerLevels, place: PermissionLocation): number => {
  if ('user' in place) return readPowerLevel.user(levels, place.key);
  if ('action' in place) return readPowerLevel.action(levels, place.key);
  if ('notification' in place) return readPowerLevel.notification(levels, place.key);
  return place.state
    ? readPowerLevel.state(levels, place.key)
    : readPowerLevel.event(levels, place.key);
};

/** Where a place is written: a name in one of the lists, or a field of its own. */
const spotOf = (place: PermissionLocation): { list: Named; key: string } | Field => {
  if ('user' in place) return place.key ? { list: 'users', key: place.key } : 'users_default';
  if ('action' in place) return place.key;
  if ('notification' in place) return { list: 'notifications', key: place.key };
  if (place.key) return { list: 'events', key: place.key };
  return place.state ? 'state_default' : 'events_default';
};

/**
 * Writes a level into the very levels given, and answers with them. All else
 * in them stays, also what is not known here.
 */
export const applyPermissionPower = (
  levels: IPowerLevels,
  place: PermissionLocation,
  power: number
): IPowerLevels => {
  const target = levels;
  const spot = spotOf(place);
  if (typeof spot === 'string') target[spot] = power;
  else {
    const names = isList(target[spot.list]) ? target[spot.list] : undefined;
    target[spot.list] = { ...names, [spot.key]: power };
  }
  return target;
};

/** The levels that hold in a room which has none: all power is with its creators. */
export const firstLevels = (creators: readonly string[]): IPowerLevels => ({
  users: Object.fromEntries(creators.map((userId) => [userId, 100])),
});
