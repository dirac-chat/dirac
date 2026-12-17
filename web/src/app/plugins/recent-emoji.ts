import type { EmojiUse } from '../../backend/protocol.gen';
import { IEmoji, getLoadedEmojiCatalog, lookupRecentNativeEmoji } from './emoji';
import { PackImageReader } from './custom-emoji';

/** Where an emoji is offered: to react with, or to write in a message. */
export type EmojiContext = 'reaction' | 'message';

export type RecentEmojiList = Array<IEmoji | PackImageReader>;

// The backend keys an emoji without its presentation selectors; skin tones,
// genders and joined sequences stay part of it.
export const normalizeEmojiKey = (key: string): string =>
  key.startsWith('mxc://') ? key : key.replace(/\uFE0F/g, '');

/**
 * The emoji the backend lists as most used, as the board shows them: a
 * custom emoji by its address and the shortcode it had when it was used, a
 * standard one as the emoji data knows it. Emoji the data does not know yet
 * are left out.
 */
export const recentEmojiList = (uses: readonly EmojiUse[]): RecentEmojiList =>
  uses.flatMap<IEmoji | PackImageReader>((use) => {
    if (use.key.startsWith('mxc://')) {
      return [new PackImageReader(use.shortcode || 'emoji', use.key, {})];
    }
    const native = lookupRecentNativeEmoji(normalizeEmojiKey(use.key));
    return native ? [native] : [];
  });

const DEFAULT_REACTION_USES: readonly EmojiUse[] = ['👍', '❤️', '😂', '🎉'].map((key) => ({ key }));

let cachedDefaults: RecentEmojiList | undefined;
let cachedDefaultsWithCatalog = false;

const defaultReactions = (): RecentEmojiList => {
  const hasCatalog = Boolean(getLoadedEmojiCatalog());
  if (!cachedDefaults || cachedDefaultsWithCatalog !== hasCatalog) {
    cachedDefaults = recentEmojiList(DEFAULT_REACTION_USES);
    cachedDefaultsWithCatalog = hasCatalog;
  }
  return cachedDefaults;
};

/** Four shortcuts, in usage order first, with defaults filling the open slots. */
export const quickReactionList = (recent: readonly RecentEmojiList[number][]): RecentEmojiList => {
  const defaults = defaultReactions();
  const seen = new Set<string>();
  const distinct = [...recent, ...defaults].filter((emoji) => {
    const key = normalizeEmojiKey('url' in emoji ? emoji.url : emoji.unicode);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return distinct.slice(0, defaults.length);
};
