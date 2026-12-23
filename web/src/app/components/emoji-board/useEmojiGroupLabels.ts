import { EmojiGroupId } from '../../plugins/emoji';

const LABELS: Record<EmojiGroupId, string> = {
  [EmojiGroupId.People]: 'Smileys & People',
  [EmojiGroupId.Nature]: 'Animals & Nature',
  [EmojiGroupId.Food]: 'Food & Drinks',
  [EmojiGroupId.Activity]: 'Activity',
  [EmojiGroupId.Travel]: 'Travel & Places',
  [EmojiGroupId.Object]: 'Objects',
  [EmojiGroupId.Symbol]: 'Symbols',
  [EmojiGroupId.Flag]: 'Flags',
};

/** What each group of ordinary emoji is called. */
export const useEmojiGroupLabels = () => LABELS;
