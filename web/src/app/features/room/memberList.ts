import { Member } from '../../../backend/protocol.gen';
import { MemberPowerTag } from '../../../types/matrix/room';
import { memberName, userIdName } from '../../hooks/useMembers';
import { Presence } from '../../hooks/presenceState';

/** A way to narrow the member list down by membership. */
export type MemberFilter = {
  name: string;
  matches: (member: Member) => boolean;
  /** Those who are gone, whom the member list may lack (`useDepartedMembers`). */
  departed?: boolean;
};

// A member who left by someone else's hand was kicked (or had an invitation
// withdrawn, or was unbanned), as before.
const removed = (member: Member) => member.changedBy !== undefined;

export const MEMBER_FILTERS: MemberFilter[] = [
  { name: 'Joined', matches: (member) => member.membership === 'joined' },
  { name: 'Invited', matches: (member) => member.membership === 'invited' },
  { name: 'Asked to join', matches: (member) => member.membership === 'knocked' },
  {
    name: 'Left',
    matches: (member) => member.membership === 'left' && !removed(member),
    departed: true,
  },
  {
    name: 'Kicked',
    matches: (member) => member.membership === 'left' && removed(member),
    departed: true,
  },
  { name: 'Banned', matches: (member) => member.membership === 'banned' },
];

export type MemberOrder = {
  name: string;
  compare: (a: Member, b: Member) => number;
};

const sortName = (member: Member) => memberName(member, member.userId).toLowerCase();
const byName = (a: Member, b: Member) => {
  const nameA = sortName(a);
  const nameB = sortName(b);
  if (nameA === nameB) return a.userId < b.userId ? -1 : 1;
  return nameA < nameB ? -1 : 1;
};

// By when the membership was set, as before; one whose time is not known
// counts as the oldest.
const since = (member: Member) => member.membershipTs ?? 0;
const byNewest = (a: Member, b: Member) => since(b) - since(a) || byName(a, b);
const byOldest = (a: Member, b: Member) => since(a) - since(b) || byName(a, b);

export const MEMBER_ORDERS: MemberOrder[] = [
  { name: 'A to Z', compare: byName },
  { name: 'Z to A', compare: (a, b) => byName(b, a) },
  { name: 'Newest', compare: byNewest },
  { name: 'Oldest', compare: byOldest },
];

/** A heading of the member list: a power tag and how many members carry it. */
export type MemberListHeader = MemberPowerTag & { count: number };

export type MemberListItem = MemberListHeader | Member;

export const isMemberListHeader = (item: MemberListItem): item is MemberListHeader =>
  !('userId' in item);

const OFFLINE_TAG: MemberPowerTag = { name: 'Offline' };
const UNKNOWN_TAG: MemberPowerTag = { name: 'Status unknown' };

/** Where a member stands apart from everyone under the power tags, if so. */
export type MemberGroup = 'offline' | 'unknown' | undefined;

/**
 * Whether the list is to stand apart those who are offline. Only a
 * homeserver that says so of somebody else keeps presence for this room at
 * all: until then, and where none does, the members stand under their power
 * tags alone, and nobody under "Offline". It starts once everyone in view
 * was answered for, so that the list is laid out once, and stays from then
 * on (`already`), so that no row moves back for a presence that was read
 * again. A homeserver known to say so from another list, or from this one
 * before it was closed (`keepsPresence`), need not say it again: the list
 * opens as it was left.
 */
export const presenceSplitsMembers = (
  presence: ReadonlyMap<string, Presence | undefined>,
  inView: readonly string[],
  ownUserId: string,
  already: boolean,
  keepsPresence: boolean
): boolean =>
  already ||
  (inView.length > 0 &&
    inView.every((userId) => presence.has(userId)) &&
    (keepsPresence ||
      [...presence].some(([userId, state]) => userId !== ownUserId && state === Presence.Offline)));

/**
 * Where a member stands by their presence once the list is split: under
 * "Offline" only when the homeserver said that they are.
 */
export const memberGroup = (presence: Presence | undefined): MemberGroup => {
  if (presence === undefined) return 'unknown';
  return presence === Presence.Offline ? 'offline' : undefined;
};

/**
 * Lays the members out under their power tags, the most powerful first. The
 * members keep the order they come in within a tag. Given `groupOf`, the
 * members it calls offline follow everyone else under an "Offline" heading,
 * and then those nothing is known of under one of their own, both in the
 * chosen `order` (as before, also when a search ordered them by match).
 */
export const memberListItems = (
  members: readonly Member[],
  creators: ReadonlySet<string>,
  getTag: (userId: string) => MemberPowerTag,
  groupOf?: (userId: string) => MemberGroup,
  order?: (a: Member, b: Member) => number
): MemberListItem[] => {
  if (groupOf) {
    const of = (group: MemberGroup) => members.filter((member) => groupOf(member.userId) === group);
    const items = memberListItems(of(undefined), creators, getTag);
    [
      { tag: OFFLINE_TAG, apart: of('offline') },
      { tag: UNKNOWN_TAG, apart: of('unknown') },
    ].forEach(({ tag, apart }) => {
      if (apart.length === 0) return;
      if (order) apart.sort(order);
      items.push({ ...tag, count: apart.length }, ...apart);
    });
    return items;
  }

  // Creators have no level of their own: they outrank every level.
  const power = (member: Member) =>
    creators.has(member.userId) ? Infinity : member.powerLevel ?? Infinity;
  const ordered = members
    .map((member, index) => ({ member, index }))
    .sort((a, b) => {
      const powerA = power(a.member);
      const powerB = power(b.member);
      if (powerA === powerB) return a.index - b.index;
      return powerA > powerB ? -1 : 1;
    });

  const items: MemberListItem[] = [];
  let previous: MemberPowerTag | undefined;
  let header: MemberListHeader | undefined;
  ordered.forEach(({ member }) => {
    const tag = getTag(member.userId);
    if (tag !== previous || !header) {
      previous = tag;
      header = { ...tag, count: 0 };
      items.push(header);
    }
    header.count += 1;
    items.push(member);
  });
  return items;
};

/** What a search of the member list matches a member by. */
export const memberSearchStrings = (member: Member, query: string): string[] => [
  member.displayName || userIdName(member.userId),
  query.startsWith('@') || query.indexOf(':') > -1 ? member.userId : userIdName(member.userId),
];
