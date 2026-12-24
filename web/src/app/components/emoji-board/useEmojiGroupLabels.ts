import type { EmojiGroupId } from '../../plugins/emoji';

const ofKind: Readonly<Record<EmojiGroupId, string>> = {
  People: 'Smileys & People',
  Nature: 'Animals & Nature',
  Food: 'Food & Drinks',
  Activity: 'Activity',
  Travel: 'Travel & Places',
  Object: 'Objects',
  Symbol: 'Symbols',
  Flag: 'Flags',
};

/** What each kind of ordinary emoji is called. */
export const useEmojiGroupLabels = () => ofKind;
