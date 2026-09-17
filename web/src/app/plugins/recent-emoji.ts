import { MatrixClient } from 'matrix-js-sdk';
import { IEmoji } from './emoji';
import { PackImageReader } from './custom-emoji';
import { EmojiContext, nativeEmojiByKey, rankEmojiUsage, scoreEmojiUsage } from './emoji-usage';
import { getEmojiUsageOperations, getEmojiUsageRevision } from './emoji-usage-store';

export type RecentEmojiList = Array<IEmoji | PackImageReader>;
const snapshots = new WeakMap<
  MatrixClient,
  { revision: number; reaction: RecentEmojiList; message: RecentEmojiList }
>();

export function getRecentEmojis(
  mx: MatrixClient,
  context: EmojiContext = 'message'
): RecentEmojiList {
  const revision = getEmojiUsageRevision(mx);
  let snapshot = snapshots.get(mx);
  if (!snapshot || snapshot.revision !== revision) {
    const scores = scoreEmojiUsage(getEmojiUsageOperations(mx), Date.now());
    const list = (kind: EmojiContext): RecentEmojiList =>
      rankEmojiUsage(scores, kind).flatMap<IEmoji | PackImageReader>((emoji) => {
        if (emoji.key.startsWith('mxc://'))
          return [new PackImageReader(emoji.shortcode ?? 'emoji', emoji.key, {})];
        const native = nativeEmojiByKey.get(emoji.key);
        return native ? [native] : [];
      });
    snapshot = { revision, reaction: list('reaction'), message: list('message') };
    snapshots.set(mx, snapshot);
  }
  // Equal half-lives mean time alone scales every score equally; no row timers.
  return snapshot[context];
}
