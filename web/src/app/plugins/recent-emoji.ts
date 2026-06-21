import { MatrixClient } from 'matrix-js-sdk';
import { getAccountData } from '../utils/room';
import { IEmoji, emojis } from './emoji';
import { AccountDataEvent } from '../../types/matrix/accountData';
import { PackImageReader } from './custom-emoji';

type EmojiUnicode = string;
type EmojiMxc = string;
type EmojiUsageCount = number;
type EmojiShortcode = string;

type NativeEmojiEntry = [EmojiUnicode, EmojiUsageCount];
type CustomEmojiEntry = [EmojiMxc, EmojiUsageCount, EmojiShortcode];
type RecentEmojiEntry = NativeEmojiEntry | CustomEmojiEntry;

export type IRecentEmojiContent = {
  recent_emoji?: RecentEmojiEntry[];
};

const isCustomEntry = (entry: RecentEmojiEntry): entry is CustomEmojiEntry => entry.length === 3;

const MAX_RECENT = 100;

const getStoredRecentEmoji = (mx: MatrixClient): RecentEmojiEntry[] => {
  const recentEmojiEvent = getAccountData(mx, AccountDataEvent.ElementRecentEmoji);
  const recentEmojiContent = recentEmojiEvent?.getContent<IRecentEmojiContent>();

  return recentEmojiContent && Array.isArray(recentEmojiContent.recent_emoji)
    ? structuredClone(recentEmojiContent.recent_emoji)
    : [];
};

function saveRecentEmojis(mx: MatrixClient, recentEmoji: RecentEmojiEntry[]) {
  const content = { recent_emoji: recentEmoji };
  mx.setAccountData(AccountDataEvent.ElementRecentEmoji as any, content as any);
  const userId = mx.getUserId();
  const baseUrl = mx.getHomeserverUrl();
  const accessToken = mx.getAccessToken();
  if (!userId || !accessToken) return;
  fetch(
    `${baseUrl}/_matrix/client/v3/user/${encodeURIComponent(userId)}/account_data/${AccountDataEvent.ElementRecentEmoji}`,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(content),
    }
  ).catch(() => undefined);
}

export const getRecentEmojis = (
  mx: MatrixClient,
  limit?: number
): Array<IEmoji | PackImageReader> => {
  const recentEmoji = getStoredRecentEmoji(mx);
  if (recentEmoji.length === 0) return [];

  return recentEmoji
    .sort((e1, e2) => e2[1] - e1[1])
    .slice(0, limit)
    .reduce<Array<IEmoji | PackImageReader>>((list, entry) => {
      if (isCustomEntry(entry)) {
        const [url, , shortcode] = entry;
        list.push(new PackImageReader(shortcode, url, {}));
      } else {
        const [unicode] = entry;
        const emoji = emojis.find((e) => e.unicode === unicode);
        if (emoji) list.push(emoji);
      }
      return list;
    }, []);
};

export function addRecentEmoji(mx: MatrixClient, unicode: string) {
  const recentEmoji = getStoredRecentEmoji(mx);

  const emojiIndex = recentEmoji.findIndex(([u]) => u === unicode);
  let entry: NativeEmojiEntry;
  if (emojiIndex < 0) {
    entry = [unicode, 1];
  } else {
    const existing = recentEmoji.splice(emojiIndex, 1)[0] as NativeEmojiEntry;
    entry = [existing[0], existing[1] + 1];
  }
  recentEmoji.unshift(entry);
  saveRecentEmojis(mx, recentEmoji.slice(0, MAX_RECENT));
}

export function addRecentCustomEmoji(mx: MatrixClient, mxc: string, shortcode: string) {
  const recentEmoji = getStoredRecentEmoji(mx);

  const emojiIndex = recentEmoji.findIndex(([u]) => u === mxc);
  let entry: CustomEmojiEntry;
  if (emojiIndex < 0) {
    entry = [mxc, 1, shortcode];
  } else {
    const existing = recentEmoji.splice(emojiIndex, 1)[0] as CustomEmojiEntry;
    entry = [existing[0], existing[1] + 1, existing[2]];
  }
  recentEmoji.unshift(entry);
  saveRecentEmojis(mx, recentEmoji.slice(0, MAX_RECENT));
}
