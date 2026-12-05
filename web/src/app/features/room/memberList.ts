import { Member } from '../../../backend/protocol.gen';
import { MemberPowerTag } from '../../../types/matrix/room';
import { memberName, userIdName } from '../../hooks/useMembers';

/** A way to narrow the member list down by membership. */
export type MemberFilter = {
  name: string;
  matches: (member: Member) => boolean;
};

// A member who left by someone else's hand was kicked (or had an invitation
// withdrawn, or was unbanned), as before.
const removed = (member: Member) => member.changedBy !== undefined;

export const MEMBER_FILTERS: MemberFilter[] = [
  { name: 'Joined', matches: (member) => member.membership === 'joined' },
  { name: 'Invited', matches: (member) => member.membership === 'invited' },
  { name: 'Left', matches: (member) => member.membership === 'left' && !removed(member) },
  { name: 'Kicked', matches: (member) => member.membership === 'left' && removed(member) },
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

/**
 * Lays the members out under their power tags, the most powerful first. The
 * members keep the order they come in within a tag. Given `isOffline`, the
 * members it picks follow everyone else under an "Offline" heading, in the
 * chosen `order` (as before, also when a search ordered them by match).
 */
export const memberListItems = (
  members: readonly Member[],
  creators: ReadonlySet<string>,
  getTag: (userId: string) => MemberPowerTag,
  isOffline?: (userId: string) => boolean,
  order?: (a: Member, b: Member) => number
): MemberListItem[] => {
  if (isOffline) {
    const offline = members.filter((member) => isOffline(member.userId));
    if (offline.length > 0) {
      const online = members.filter((member) => !isOffline(member.userId));
      const items = memberListItems(online, creators, getTag);
      if (order) offline.sort(order);
      items.push({ ...OFFLINE_TAG, count: offline.length }, ...offline);
      return items;
    }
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
