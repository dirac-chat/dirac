import type { EmojiUse } from '../../backend/protocol.gen';
import { IEmoji, emojis } from './emoji';
import { PackImageReader } from './custom-emoji';

/** Where an emoji is offered: to react with, or to write in a message. */
export type EmojiContext = 'reaction' | 'message';

export type RecentEmojiList = Array<IEmoji | PackImageReader>;

// The backend keys an emoji without its presentation selectors; skin tones,
// genders and joined sequences stay part of it.
export const normalizeEmojiKey = (key: string): string =>
  key.startsWith('mxc://') ? key : key.replace(/️/g, '');

export const nativeEmojiByKey = new Map<string, IEmoji>();
emojis.forEach((emoji) => {
  nativeEmojiByKey.set(normalizeEmojiKey(emoji.unicode), emoji);
  emoji.skins?.forEach((skin) => {
    nativeEmojiByKey.set(normalizeEmojiKey(skin.unicode), {
      ...skin,
      shortcode: emoji.shortcode,
    });
  });
});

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
    const native = nativeEmojiByKey.get(normalizeEmojiKey(use.key));
    return native ? [native] : [];
  });

const DEFAULT_REACTIONS = recentEmojiList(['👍', '❤️', '😂', '🎉'].map((key) => ({ key })));

/** Four shortcuts, in usage order first, with defaults filling the open slots. */
export const quickReactionList = (recent: readonly RecentEmojiList[number][]): RecentEmojiList => {
  const seen = new Set<string>();
  const distinct = [...recent, ...DEFAULT_REACTIONS].filter((emoji) => {
    const key = normalizeEmojiKey('url' in emoji ? emoji.url : emoji.unicode);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return distinct.slice(0, DEFAULT_REACTIONS.length);
};
