import type { UserRecency } from '../../../../backend/protocol.gen';
import { normalForm } from '../../../utils/unicode';

/** A user's recency in a room: the later of when they last spoke there and
 * when the account last mentioned them there in a message it sent. */
export type MentionRecency = ReadonlyMap<string, number>;

export const mentionRecency = (users: ReadonlyArray<UserRecency> | undefined): MentionRecency => {
  const recency = new Map<string, number>();
  users?.forEach(({ userId, spoke, mentioned }) => {
    const latest = Math.max(spoke ?? 0, mentioned ?? 0);
    if (latest > 0) recency.set(userId, latest);
  });
  return recency;
};

/** Lower case, without accents, for comparing what the user typed. */
const folded = (text: string): string =>
  normalForm(text, 'NFD').replace(/\p{M}/gu, '').toLocaleLowerCase();

/**
 * The order of a room's suggestions for a mention of `query` (what follows
 * the "@"). `items` are the users that match, in the order matching gives
 * them. Those whose name or user name starts with the query come first,
 * then the other matches; with no query there is one group. Within a group
 * the most recent user comes first, by `recency`; users with none follow
 * all who have one, in the order they came in.
 */
export const orderMentions = <T>(
  items: ReadonlyArray<T>,
  query: string,
  recency: MentionRecency,
  userIdOf: (item: T) => string,
  namesOf: (item: T) => ReadonlyArray<string>
): T[] => {
  const typed = folded(query.replace(/^@/, ''));
  const tier = (item: T): number => {
    if (!typed) return 0;
    return namesOf(item).some((name) => folded(name.replace(/^@/, '')).startsWith(typed)) ? 0 : 1;
  };
  return items
    .map((item, index) => ({
      item,
      index,
      tier: tier(item),
      latest: recency.get(userIdOf(item)),
    }))
    .sort(
      (a, b) =>
        a.tier - b.tier ||
        (a.latest === undefined ? 1 : 0) - (b.latest === undefined ? 1 : 0) ||
        (b.latest ?? 0) - (a.latest ?? 0) ||
        a.index - b.index
    )
    .map(({ item }) => item);
};
