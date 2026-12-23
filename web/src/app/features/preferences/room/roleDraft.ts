import type { JsonValue } from '../../../../backend/protocol.gen';
import type { MemberPowerTag } from '../../../../types/matrix/room';
import { omit } from '../omit';
import type { Content } from './access/addressList';

/** What is changed of the roles and not saved: a role by its level, or none where it goes. */
export type RoleDraft = Record<string, MemberPowerTag | null>;

/** The event as it is now with the changed roles in it; all others stay as they are. */
export const withRoles = (now: Content, draft: RoleDraft): Content => {
  const next = { ...now };
  Object.entries(draft).forEach(([level, role]) => {
    if (!role) {
      delete next[level];
      return;
    }
    const stored = next[level];
    const kept =
      stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Content) : {};
    const { name, color, icon } = role;
    next[level] = {
      ...omit(kept, 'color', 'icon'),
      name: name.trim(),
      ...(color ? { color } : {}),
      ...(icon?.key ? { icon: { key: icon.key } } : {}),
    } as JsonValue;
  });
  return next;
};

/** A level as it is typed, or why it is none for a new role. */
export const typedLevel = (
  typed: string,
  taken: readonly number[],
  highest: number
): { level: number } | { problem: string } => {
  const text = typed.trim();
  if (!/^-?\d{1,9}$/.test(text)) return { problem: 'The level is a whole number.' };
  const level = Number(text);
  if (taken.includes(level)) return { problem: `There is a role with level ${level} already.` };
  if (level > highest) return { problem: `Level ${highest} is the highest in this room.` };
  return { level };
};
