import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { MatrixClient } from 'matrix-js-sdk';
import { getRecentEmojis, RecentEmojiList } from '../plugins/recent-emoji';
import { EmojiContext } from '../plugins/emoji-usage';
import { subscribeEmojiUsage } from '../plugins/emoji-usage-store';

export type { RecentEmojiList } from '../plugins/recent-emoji';
export const getRecentEmojiSnapshot = getRecentEmojis;
export const subscribeRecentEmoji = subscribeEmojiUsage;

export const useRecentEmoji = (
  mx: MatrixClient,
  limit?: number,
  context: EmojiContext = 'message',
  frozen = false
): RecentEmojiList => {
  const subscribe = useCallback((listener: () => void) => subscribeEmojiUsage(mx, listener), [mx]);
  const getSnapshot = useCallback(() => getRecentEmojis(mx, context), [mx, context]);
  const all = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const previous = useRef({ mx, context, list: all });
  if (!frozen || previous.current.mx !== mx || previous.current.context !== context) {
    previous.current = { mx, context, list: all };
  }
  const {list} = previous.current;
  return useMemo(() => (limit === undefined ? list : list.slice(0, limit)), [list, limit]);
};
