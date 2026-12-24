import { IconSrc, Icons } from 'folds';
import type { EmojiGroupId } from '../../plugins/emoji';

const { Smile, Leaf, Cup, Ball, Photo, Bulb, Peace, Flag } = Icons;
const ofKind: Readonly<Record<EmojiGroupId, IconSrc>> = {
  People: Smile,
  Nature: Leaf,
  Food: Cup,
  Activity: Ball,
  Travel: Photo,
  Object: Bulb,
  Symbol: Peace,
  Flag,
};

/** The icon of each kind of ordinary emoji. */
export const useEmojiGroupIcons = () => ofKind;
