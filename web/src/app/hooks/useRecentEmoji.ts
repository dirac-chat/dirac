import { useMemo, useRef } from 'react';
import { useAccount, useStreamValue } from '../../backend/hooks';
import { EmojiContext, RecentEmojiList, recentEmojiList } from '../plugins/recent-emoji';

export type { EmojiContext, RecentEmojiList } from '../plugins/recent-emoji';

const NO_PARAMS = {};
const NONE: RecentEmojiList = [];

/**
 * The emoji the user uses most in a context, most used first. While `frozen`,
 * the list stays as it was once it arrived, so that a row of them does not
 * shift under the pointer when a reaction is added.
 */
export const useRecentEmoji = (
  limit: number | undefined,
  context: EmojiContext,
  frozen = false
): RecentEmojiList => {
  const recent = useStreamValue('recentEmoji', NO_PARAMS, useAccount());
  const uses = recent?.[context];
  const all = useMemo(() => (uses ? recentEmojiList(uses) : NONE), [uses]);
  const previous = useRef({ context, list: all, arrived: !!uses });
  if (!frozen || !previous.current.arrived || previous.current.context !== context) {
    previous.current = { context, list: all, arrived: !!uses };
  }
  const { list } = previous.current;
  return useMemo(() => (limit === undefined ? list : list.slice(0, limit)), [list, limit]);
};
