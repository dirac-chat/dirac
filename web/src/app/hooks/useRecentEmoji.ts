import { useMemo, useRef } from 'react';
import { useAccount, useStreamValue } from '../../backend/hooks';
import {
  EmojiContext,
  quickReactionList,
  RecentEmojiList,
  recentEmojiList,
} from '../plugins/recent-emoji';
import { usePicturesHeld } from '../state/hooks/picturesHeld';

export type { EmojiContext, RecentEmojiList } from '../plugins/recent-emoji';

const NO_PARAMS = {};
const NONE: RecentEmojiList = [];

const useEmojiHistory = (
  context: EmojiContext,
  frozen: boolean,
  freezeBeforeArrival = false
): RecentEmojiList => {
  const recent = useStreamValue('recentEmoji', NO_PARAMS, useAccount());
  const uses = recent?.[context];
  const all = useMemo(() => (uses ? recentEmojiList(uses) : NONE), [uses]);
  const previous = useRef({ context, list: all, arrived: !!uses });
  if (
    !frozen ||
    (!freezeBeforeArrival && !previous.current.arrived) ||
    previous.current.context !== context
  ) {
    previous.current = { context, list: all, arrived: !!uses };
  }
  return previous.current.list;
};

/** The most used emoji in a context. When frozen, hold the first available history. */
export const useRecentEmoji = (
  limit: number | undefined,
  context: EmojiContext,
  frozen = false
): RecentEmojiList => {
  const list = useEmojiHistory(context, frozen);
  return useMemo(() => (limit === undefined ? list : list.slice(0, limit)), [list, limit]);
};

/** While frozen, keep the same shortcuts even if history arrives for the first time. */
export const useQuickReactions = (frozen: boolean): RecentEmojiList => {
  const list = useEmojiHistory('reaction', frozen, true);
  const held = usePicturesHeld();
  return useMemo(
    () => quickReactionList(held ? list.filter((emoji) => !('url' in emoji)) : list),
    [list, held]
  );
};
