import { StateEvent, MessageEvent } from '../../../../types/matrix/room';
import {
  IPowerLevels,
  PermissionLocation,
  applyPermissionPower,
  getPermissionPower,
  readPowerLevel,
} from '../../../hooks/usePowerLevels';

/** Something people may do, and where the room keeps from which level on. */
export type Permission = {
  id: string;
  name: string;
  note?: string;
  /** More than one where a line stands for several that belong together. */
  places: PermissionLocation[];
};
export type PermissionGroup = { title: string; permissions: Permission[] };

const state = (key: string): PermissionLocation => ({ state: true, key });
const message = (key: string): PermissionLocation => ({ key });

export const LEVELS_PLACE = state(StateEvent.RoomPowerLevels);

const people: PermissionGroup = {
  title: 'People',
  permissions: [
    { id: 'invite', name: 'Invite', places: [{ action: true, key: 'invite' }] },
    { id: 'remove', name: 'Remove', places: [{ action: true, key: 'kick' }] },
    { id: 'ban', name: 'Ban', places: [{ action: true, key: 'ban' }] },
  ],
};

const settings = (what: 'room' | 'space'): Permission[] => [
  {
    id: 'profile',
    name: 'Change picture, name and topic',
    places: [state(StateEvent.RoomAvatar), state(StateEvent.RoomName), state(StateEvent.RoomTopic)],
  },
  {
    id: 'access',
    name: what === 'room' ? 'Change access and history' : 'Change access',
    places: [
      state(StateEvent.RoomJoinRules),
      state(StateEvent.RoomCanonicalAlias),
      ...(what === 'room' ? [state(StateEvent.RoomHistoryVisibility)] : []),
    ],
  },
  { id: 'levels', name: 'Change permissions', places: [LEVELS_PLACE] },
  { id: 'roles', name: 'Name and color roles', places: [state(StateEvent.PowerLevelTags)] },
  {
    id: 'emojis',
    name: 'Manage emojis and stickers',
    places: [state(StateEvent.PoniesRoomEmotes)],
  },
  { id: 'servers', name: 'Block whole servers', places: [state(StateEvent.RoomServerAcl)] },
  { id: 'upgrade', name: `Upgrade the ${what}`, places: [state(StateEvent.RoomTombstone)] },
  { id: 'state', name: 'Change everything else', places: [{ state: true }] },
];

const start: PermissionGroup = {
  title: 'New people',
  permissions: [{ id: 'start', name: 'They start as', places: [{ user: true }] }],
};

export const ROOM_PERMISSIONS: PermissionGroup[] = [
  {
    title: 'Writing',
    permissions: [
      { id: 'write', name: 'Write messages', places: [message(MessageEvent.RoomMessage)] },
      { id: 'stickers', name: 'Send stickers', places: [message(MessageEvent.Sticker)] },
      { id: 'react', name: 'React', places: [message(MessageEvent.Reaction)] },
      {
        id: 'everyone',
        name: 'Call everyone with @room',
        places: [{ notification: true, key: 'room' }],
      },
      { id: 'pin', name: 'Pin messages', places: [state(StateEvent.RoomPinnedEvents)] },
      { id: 'events', name: 'Send everything else', places: [{}] },
    ],
  },
  {
    title: 'Calls',
    permissions: [
      { id: 'call', name: 'Join a call', places: [state(StateEvent.GroupCallMemberPrefix)] },
    ],
  },
  {
    ...people,
    permissions: [
      ...people.permissions,
      {
        id: 'delete',
        name: 'Delete messages of others',
        places: [{ action: true, key: 'redact' }],
      },
      {
        id: 'deleteOwn',
        name: 'Delete their own messages',
        places: [message(MessageEvent.RoomRedaction)],
      },
    ],
  },
  {
    title: 'Room',
    permissions: [
      ...settings('room').slice(0, 2),
      { id: 'encrypt', name: 'Turn on encryption', places: [state(StateEvent.RoomEncryption)] },
      ...settings('room').slice(2, -2),
      { id: 'widgets', name: 'Change widgets', places: [state('im.vector.modular.widgets')] },
      ...settings('room').slice(-2),
    ],
  },
  start,
];

export const SPACE_PERMISSIONS: PermissionGroup[] = [
  {
    title: 'Rooms',
    permissions: [
      { id: 'children', name: 'Add and take out rooms', places: [state(StateEvent.SpaceChild)] },
      { id: 'events', name: 'Send messages to the space', places: [{}] },
    ],
  },
  people,
  { title: 'Space', permissions: settings('space') },
  start,
];

/** The levels a line has now, the lowest first: more than one while they differ. */
export const levelsNow = (levels: IPowerLevels, { places }: Permission): number[] =>
  [...new Set(places.map((place) => getPermissionPower(levels, place)))].sort((a, b) => a - b);

/** What is chosen and not applied yet, by the line's ID. */
export type Chosen = Record<string, number>;

const asRecord = (value: unknown): Record<string, number> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, number>)
    : {};

/**
 * The event as it is now with the chosen levels in it, and nothing else of
 * it changed: what somebody else set meanwhile stays as they set it.
 */
export const withChosen = (
  now: IPowerLevels,
  permissions: readonly Permission[],
  chosen: Chosen
): IPowerLevels => {
  const next = structuredClone(now);
  permissions.forEach((permission) => {
    const level = chosen[permission.id];
    if (level === undefined) return;
    permission.places.forEach((place) => {
      if (getPermissionPower(next, place) === level) return;
      // An odd value in the place of a list holds nothing.
      if ('notification' in place) next.notifications = asRecord(next.notifications);
      else if (!('user' in place) && !('action' in place) && place.key) {
        next.events = asRecord(next.events);
      }
      applyPermissionPower(next, place, level);
    });
  });
  return next;
};

/** Whether the account could not change the permissions back afterwards. */
export const locksOut = (next: IPowerLevels, userId: string, founder: boolean): boolean =>
  !founder && getPermissionPower(next, LEVELS_PLACE) > readPowerLevel.user(next, userId);
