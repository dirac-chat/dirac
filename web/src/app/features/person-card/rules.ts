import type { Member, Membership } from '../../../backend/protocol.gen';
import { compareNames } from '../../utils/unicode';

/** How a person stands to the room the card is opened for. */
export type Standing = 'here' | 'invited' | 'banned' | 'kicked' | 'asking' | 'away';

export const standingOf = (
  member: Pick<Member, 'userId' | 'membership' | 'changedBy'> | undefined
): Standing => {
  if (!member) return 'away';
  const { membership, changedBy, userId } = member;
  if (membership === 'joined') return 'here';
  if (membership === 'invited' || membership === 'banned') return membership;
  if (membership === 'knocked') return 'asking';
  if (membership === 'left' && changedBy && changedBy !== userId) return 'kicked';
  return 'away';
};

const SHOWS_PICTURES: readonly (Membership | undefined)[] = ['joined', 'invited', 'knocked'];

/**
 * Whether a banner may show at all. Someone who was put out of the room does
 * not go on showing pictures in it, and what the user hides stays hidden. One's
 * own always shows: it can be changed right there.
 */
export const mayShowBanner = (person: {
  own: boolean;
  membership: Membership | undefined;
  blocked: boolean;
  mediaHidden: boolean;
  /** Whether pictures load by themselves in the room. */
  picturesLoad: boolean;
  /** Whether the account's homeserver has fields for one. */
  serverHasFields: boolean;
}): boolean =>
  person.serverHasFields &&
  (person.own ||
    (!person.blocked &&
      !person.mediaHidden &&
      person.picturesLoad &&
      SHOWS_PICTURES.includes(person.membership)));

/** Whether the first has more power than the second; creators have all of it, `Infinity`. */
export const outranks = (own: number, theirs: number): boolean => own > theirs;

export type Rights = {
  invite: boolean;
  /** Also takes an invitation back. */
  kick: boolean;
  ban: boolean;
  unban: boolean;
  /** Give the person another role. */
  role: boolean;
};

/** What the account may do with a person in the room, by its rights there and by both their power. */
export const rightsOver = (person: {
  own: boolean;
  ownPower: number;
  theirPower: number;
  can: { invite: boolean; kick: boolean; ban: boolean; levels: boolean };
}): Rights => {
  const { own, ownPower, theirPower, can } = person;
  const above = !own && outranks(ownPower, theirPower);
  return {
    invite: !own && can.invite,
    kick: can.kick && above,
    ban: can.ban && above,
    unban: !own && can.ban,
    role: can.levels && theirPower !== Infinity && (own || above),
  };
};

/** The roles one may give, from the most powerful down: none above one's own. */
export const rolesToGive = (levels: readonly number[], ownPower: number): number[] =>
  [...new Set(levels)].filter((level) => level <= ownPower).sort((a, b) => b - a);

/** What to ask before a role is given: what cannot be taken back by oneself. */
export const askBeforeRole = (change: {
  own: boolean;
  from: number;
  to: number;
  ownPower: number;
}): 'resign' | 'equal' | undefined => {
  if (change.own) return change.to < change.from ? 'resign' : undefined;
  return change.to >= change.ownPower ? 'equal' : undefined;
};

type JsonObject = Record<string, unknown>;
const objectOf = (value: unknown): JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {};

/**
 * The room's power levels as they stand in the room (`undefined`: it has
 * none), with one person's changed and nothing else. Where there are none the
 * creators have full power without being named: they are, so that they keep it.
 */
export const withRole = (
  content: unknown,
  userId: string,
  level: number,
  creators: readonly string[]
): JsonObject => {
  const users =
    content === undefined
      ? Object.fromEntries(creators.map((creator) => [creator, 100]))
      : objectOf(objectOf(content).users);
  return { ...objectOf(content), users: { ...users, [userId]: level } };
};

export type Entry =
  | 'copyLink'
  | 'serverRooms'
  | 'openServer'
  | 'verify'
  | 'hideMedia'
  | 'showMedia'
  | 'blockMentions'
  | 'allowMentions'
  | 'block'
  | 'unblock'
  | 'report'
  | 'permissions'
  | 'kick'
  | 'ban';

/** The card's menu, group by group. What cannot be done is not in it; the last is about the room. */
export const menuOf = (person: {
  own: boolean;
  verifiable: boolean;
  mediaHidden: boolean;
  mentionsBlocked: boolean;
  blocked: boolean;
  standing: Standing;
  rights: Pick<Rights, 'kick' | 'ban'>;
}): Entry[][] => {
  const { own, standing, rights } = person;
  const about: Entry[] = ['copyLink', 'serverRooms', 'openServer'];
  if (own) return [about, ['permissions']];
  if (person.verifiable) about.push('verify');
  const room: Entry[] = ['permissions'];
  if (rights.kick && standing === 'here') room.push('kick');
  if (rights.ban && standing !== 'banned') room.push('ban');
  return [
    about,
    [
      person.mediaHidden ? 'showMedia' : 'hideMedia',
      person.mentionsBlocked ? 'allowMentions' : 'blockMentions',
      person.blocked ? 'unblock' : 'block',
      'report',
    ],
    room,
  ];
};

type Listed = { roomId: string; name: string; isSpace: boolean; isDirect: boolean };

const kindOf = ({ isSpace, isDirect }: Listed): number => {
  if (isSpace) return 0;
  return isDirect ? 2 : 1;
};

/** Mutual rooms as they are listed: spaces, rooms, then direct messages, each by name. */
export const inListOrder = <T extends Listed>(rooms: readonly T[]): T[] =>
  [...rooms].sort((a, b) => kindOf(a) - kindOf(b) || compareNames(a.name, b.name));
