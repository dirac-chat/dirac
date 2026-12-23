import type { RoomSummary, UserRef } from '../../../backend/protocol.gen';
import { parseMatrixToUser } from '../../plugins/matrix-to';
import { getMxIdLocalPart, getMxIdServer, isUserId } from '../../utils/matrix';
import { isServerName } from '../../utils/serverName';
import { normalForm } from '../../utils/unicode';

export type Person = { userId: string; name: string; picture?: string };

/** How many people show before something is typed, and at most of those found. */
export const MOST_PEOPLE = 30;

export const personOf = ({ userId, displayName, avatarUrl }: UserRef): Person => ({
  userId,
  name: displayName?.trim() || getMxIdLocalPart(userId) || userId,
  picture: avatarUrl,
});

const byNewest = (a: { ts: number }, b: { ts: number }) => b.ts - a.ts;

/**
 * Everyone the list of rooms alone tells of: whom one has a direct chat with,
 * then who wrote last, then who else is named by a room. Each once, without
 * oneself and those in `without`.
 */
export const knownPeople = (
  rooms: readonly RoomSummary[],
  own: string,
  without: readonly string[] = []
): Person[] => {
  const joined = rooms.filter((room) => room.membership === 'joined' && !room.isSpace);
  const profiles = new Map<string, UserRef>();
  const chats: { userId: string; ts: number }[] = [];
  const wrote: { userId: string; ts: number }[] = [];
  const named: { userId: string; ts: number }[] = [];
  joined.forEach((room) => {
    const ts = room.recencyTs ?? 0;
    room.heroes.forEach((hero) => {
      const known = profiles.get(hero.userId);
      profiles.set(hero.userId, {
        userId: hero.userId,
        displayName: known?.displayName ?? hero.displayName,
        avatarUrl: known?.avatarUrl ?? hero.avatarUrl,
      });
      named.push({ userId: hero.userId, ts });
    });
    if (room.isDirect && room.dmPartner) chats.push({ userId: room.dmPartner, ts });
    const { latest } = room;
    if (latest?.sender) {
      wrote.push({ userId: latest.sender, ts: latest.ts });
      const { senderProfile } = latest;
      if (senderProfile && !profiles.has(latest.sender)) {
        profiles.set(latest.sender, senderProfile);
      }
    }
  });
  const left = new Set([own, ...without]);
  return [chats, wrote, named].flatMap((group) =>
    group.sort(byNewest).flatMap(({ userId }) => {
      if (left.has(userId) || !isUserId(userId)) return [];
      left.add(userId);
      return [personOf(profiles.get(userId) ?? { userId })];
    })
  );
};

const plain = (text: string): string => normalForm(text, 'NFKC').toLowerCase();

/** What is looked for: an "@" in front does not matter. */
export const wordsOf = (typed: string): string => typed.trim().replace(/^@/, '');

/** Those whose name or address has the words in it, the ones that begin with them first. */
export const findPeople = (people: readonly Person[], typed: string): Person[] => {
  const words = plain(wordsOf(typed));
  if (!words) return [...people];
  const begins: Person[] = [];
  const holds: Person[] = [];
  people.forEach((person) => {
    const name = plain(person.name);
    const address = plain(person.userId.slice(1));
    if (name.startsWith(words) || address.startsWith(words)) begins.push(person);
    else if (name.includes(words) || address.includes(words)) holds.push(person);
  });
  return [...begins, ...holds];
};

/** The person a whole address names, typed out or in a link to them. */
export const addressIn = (typed: string): string | undefined => {
  const text = typed.trim();
  let userId: string | undefined = text;
  if (/^https?:\/\//i.test(text)) {
    try {
      userId = parseMatrixToUser(decodeURIComponent(text).replace(/\?.*$/, ''));
    } catch {
      userId = undefined;
    }
  }
  return userId && isUserId(userId) && isServerName(getMxIdServer(userId)) ? userId : undefined;
};

/** Whether the own server can be asked for these words: a name begun, not a whole address. */
export const canLookUp = (typed: string): boolean =>
  wordsOf(typed).length >= 2 &&
  addressIn(typed) === undefined &&
  !/^https?:\/\//i.test(typed.trim());

/** The people in a server's answer; whatever in it is no person is left out. */
export const peopleInAnswer = (answer: unknown): Person[] => {
  const results = (answer as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return [];
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  const seen = new Set<string>();
  return results.flatMap((one: Record<string, unknown> | null) => {
    const userId = text(one?.user_id);
    if (!userId || !isUserId(userId) || seen.has(userId)) return [];
    seen.add(userId);
    return [
      personOf({
        userId,
        displayName: text(one?.display_name),
        avatarUrl: text(one?.avatar_url),
      }),
    ];
  });
};
