import type { Member } from '../../../../backend/protocol.gen';
import { memberName } from '../../../hooks/useMembers';
import { normalForm } from '../../../utils/unicode';

/** People of one role, or everyone a filter leaves. */
export type MemberGroup = { name: string; members: Member[] };

const plain = (text: string): string => normalForm(text, 'NFKC').toLocaleLowerCase();

/** Whether what is typed is in a member's name, or in the whole ID if it looks like one. */
export const isMeant = (member: Member, typed: string): boolean => {
  const query = plain(typed.trim());
  if (!query) return true;
  if (query.startsWith('@') || query.includes(':')) return plain(member.userId).includes(query);
  return plain(memberName(member, member.userId)).includes(query);
};

/**
 * The members under what the room calls their role, the highest first, each
 * role once whatever levels it covers; within one they keep their order.
 */
export const byRole = (
  members: readonly Member[],
  levelOf: (member: Member) => number,
  nameOf: (level: number) => string
): MemberGroup[] => {
  const levels = new Map<number, Member[]>();
  members.forEach((member) => {
    const level = levelOf(member);
    levels.set(level, [...(levels.get(level) ?? []), member]);
  });
  const groups = new Map<string, Member[]>();
  [...levels.keys()]
    .sort((a, b) => b - a)
    .forEach((level) => {
      const name = nameOf(level);
      groups.set(name, [...(groups.get(name) ?? []), ...(levels.get(level) ?? [])]);
    });
  return [...groups].map(([name, all]) => ({ name, members: all }));
};

/** The first `count` of all the groups' members, in the groups they are in. */
export const firstOf = (groups: readonly MemberGroup[], count: number): MemberGroup[] => {
  let left = count;
  return groups.flatMap(({ name, members }) => {
    const shown = members.slice(0, left);
    left -= shown.length;
    return shown.length > 0 ? [{ name, members: shown }] : [];
  });
};
