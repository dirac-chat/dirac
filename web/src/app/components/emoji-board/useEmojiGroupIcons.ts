import { IconSrc, Icons } from 'folds';
import { EmojiGroupId } from '../../plugins/emoji';

const ICONS: Record<EmojiGroupId, IconSrc> = {
  [EmojiGroupId.People]: Icons.Smile,
  [EmojiGroupId.Nature]: Icons.Leaf,
  [EmojiGroupId.Food]: Icons.Cup,
  [EmojiGroupId.Activity]: Icons.Ball,
  [EmojiGroupId.Travel]: Icons.Photo,
  [EmojiGroupId.Object]: Icons.Bulb,
  [EmojiGroupId.Symbol]: Icons.Peace,
  [EmojiGroupId.Flag]: Icons.Flag,
};

/** The icon of each group of ordinary emoji. */
export const useEmojiGroupIcons = () => ICONS;
