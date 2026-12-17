import { compiledEmojiCatalog } from './emoji-catalog.data';
import { EmojiGroupId, IEmoji, IEmojiGroup, registerEmojiCatalog } from './emoji';

export const emojiGroups: IEmojiGroup[] = [
  { id: EmojiGroupId.People, order: 0, emojis: [] },
  { id: EmojiGroupId.Nature, order: 1, emojis: [] },
  { id: EmojiGroupId.Food, order: 2, emojis: [] },
  { id: EmojiGroupId.Activity, order: 3, emojis: [] },
  { id: EmojiGroupId.Travel, order: 4, emojis: [] },
  { id: EmojiGroupId.Object, order: 5, emojis: [] },
  { id: EmojiGroupId.Symbol, order: 6, emojis: [] },
  { id: EmojiGroupId.Flag, order: 7, emojis: [] },
];

export const emojis: IEmoji[] = [];
export const nativeEmojiByKey = new Map<string, IEmoji>();

const stripFe0f = (value: string): string => value.replace(/\uFE0F/g, '');

compiledEmojiCatalog.forEach(
  ([groupIndex, hexcode, unicode, label, shortcode, shortcodes, skinTuples]) => {
    const skins = skinTuples?.map(([skinHexcode, skinUnicode, skinLabel]) => ({
      hexcode: skinHexcode,
      unicode: skinUnicode,
      label: skinLabel,
    }));

    const em: IEmoji = {
      hexcode,
      unicode,
      label,
      shortcode,
      ...(shortcodes ? { shortcodes } : {}),
      ...(skins ? { skins } : {}),
    };

    emojiGroups[groupIndex].emojis.push(em);
    emojis.push(em);

    nativeEmojiByKey.set(stripFe0f(unicode), em);
    skins?.forEach((skin) => {
      nativeEmojiByKey.set(stripFe0f(skin.unicode), {
        ...skin,
        shortcode,
      });
    });
  }
);

registerEmojiCatalog({ emojis, emojiGroups, nativeEmojiByKey });
