/** What one can react with; others hear the name and see the emoji. */
export type CallReaction = { emoji: string; name: string };

/** Offered at once. */
export const FIRST_REACTIONS: readonly CallReaction[] = [
  { emoji: '👍', name: 'thumbsup' },
  { emoji: '🎉', name: 'party' },
  { emoji: '👏', name: 'clapping' },
  { emoji: '🐶', name: 'dog' },
  { emoji: '🐱', name: 'cat' },
];

export const MORE_REACTIONS: readonly CallReaction[] = [
  { emoji: '❤️', name: 'heart' },
  { emoji: '😂', name: 'joy' },
  { emoji: '😮', name: 'surprised' },
  { emoji: '😢', name: 'crying' },
  { emoji: '🤔', name: 'thinking' },
  { emoji: '👀', name: 'eyes' },
  { emoji: '👋', name: 'wave' },
  { emoji: '🙏', name: 'thanks' },
  { emoji: '👎', name: 'thumbsdown' },
  { emoji: '🔥', name: 'fire' },
  { emoji: '🚀', name: 'rocket' },
  { emoji: '💯', name: 'hundred' },
];
