import { CompactEmoji, fromUnicodeToHexcode } from 'emojibase';
import emojisData from 'emojibase-data/en/compact.json';
import joypixels from 'emojibase-data/en/shortcodes/joypixels.json';
import emojibase from 'emojibase-data/en/shortcodes/emojibase.json';
import emojiVersions from 'emojibase-data/versions/emoji.json';

export type IEmoji = CompactEmoji & {
  shortcode: string;
};

export enum EmojiGroupId {
  People = 'People',
  Nature = 'Nature',
  Food = 'Food',
  Activity = 'Activity',
  Travel = 'Travel',
  Object = 'Object',
  Symbol = 'Symbol',
  Flag = 'Flag',
}

export type IEmojiGroup = {
  id: EmojiGroupId;
  order: number;
  emojis: IEmoji[];
};

/**
 * Shortcodes emojibase-data 18 renamed, kept as search aliases so that a name
 * people learned still finds its emoji. The new name is the one shown.
 * plugins/emoji.test.ts fails if a shortcode of an earlier release no longer
 * finds its emoji, which is when this list needs another entry.
 */
const RENAMED_SHORTCODES: Record<string, string[]> = {
  '1F6B6-200D-27A1-FE0F': ['person_walking_right'],
  '1F6B6-200D-2640-FE0F-200D-27A1-FE0F': ['woman_walking_right'],
  '1F6B6-200D-2642-FE0F-200D-27A1-FE0F': ['man_walking_right'],
  '1F9CE-200D-27A1-FE0F': ['person_kneeling_right'],
  '1F9CE-200D-2640-FE0F-200D-27A1-FE0F': ['woman_kneeling_right'],
  '1F9CE-200D-2642-FE0F-200D-27A1-FE0F': ['man_kneeling_right'],
  '1F9D1-200D-1F9AF-200D-27A1-FE0F': ['person_with_white_cane_right'],
  '1F468-200D-1F9AF-200D-27A1-FE0F': ['man_with_white_cane_right'],
  '1F469-200D-1F9AF-200D-27A1-FE0F': ['woman_with_white_cane_right'],
  '1F9D1-200D-1F9BC-200D-27A1-FE0F': ['person_in_motorized_wheelchair_right'],
  '1F468-200D-1F9BC-200D-27A1-FE0F': ['man_in_motorized_wheelchair_right'],
  '1F469-200D-1F9BC-200D-27A1-FE0F': ['woman_in_motorized_wheelchair_right'],
  '1F9D1-200D-1F9BD-200D-27A1-FE0F': ['person_in_manual_wheelchair_right'],
  '1F468-200D-1F9BD-200D-27A1-FE0F': ['man_in_manual_wheelchair_right'],
  '1F469-200D-1F9BD-200D-27A1-FE0F': ['woman_in_manual_wheelchair_right'],
  '1F3C3-200D-27A1-FE0F': ['person_running_right'],
  '1F3C3-200D-2640-FE0F-200D-27A1-FE0F': ['woman_running_right'],
  '1F3C3-200D-2642-FE0F-200D-27A1-FE0F': ['man_running_right'],
  '1F9D1-200D-1F9D1-200D-1F9D2': ['family_aac'],
  '1F9D1-200D-1F9D1-200D-1F9D2-200D-1F9D2': ['family_aacc'],
  '1F9D1-200D-1F9D2': ['family_ac'],
  '1F9D1-200D-1F9D2-200D-1F9D2': ['family_acc'],
};

export const getShortcodesFor = (hexcode: string): string[] | string | undefined =>
  joypixels[hexcode] || emojibase[hexcode];

export const getShortcodeFor = (hexcode: string): string | undefined => {
  const shortcode = joypixels[hexcode] || emojibase[hexcode];
  return Array.isArray(shortcode) ? shortcode[0] : shortcode;
};

export const getHexcodeForEmoji = fromUnicodeToHexcode;

/**
 * The newest emoji release the bundled font draws (`Twemoji.Mozilla.v15.1.0`,
 * `src/index.css`). Emoji the data knows from later releases would show as
 * a box with their code, so the board leaves them out, skin tones included.
 */
const FONT_EMOJI_VERSION = 15.1;
const undrawable = new Set(
  Object.entries(emojiVersions as Record<string, string[]>)
    .filter(([version]) => Number(version) > FONT_EMOJI_VERSION)
    .flatMap(([, hexcodes]) => hexcodes)
);
/** Whether the bundled font draws the emoji (by its hexcode). */
export const isDrawnEmoji = (hexcode: string): boolean => !undrawable.has(hexcode);

export const emojiGroups: IEmojiGroup[] = [
  {
    id: EmojiGroupId.People,
    order: 0,
    emojis: [],
  },
  {
    id: EmojiGroupId.Nature,
    order: 1,
    emojis: [],
  },
  {
    id: EmojiGroupId.Food,
    order: 2,
    emojis: [],
  },
  {
    id: EmojiGroupId.Activity,
    order: 3,
    emojis: [],
  },
  {
    id: EmojiGroupId.Travel,
    order: 4,
    emojis: [],
  },
  {
    id: EmojiGroupId.Object,
    order: 5,
    emojis: [],
  },
  {
    id: EmojiGroupId.Symbol,
    order: 6,
    emojis: [],
  },
  {
    id: EmojiGroupId.Flag,
    order: 7,
    emojis: [],
  },
];

export const emojis: IEmoji[] = [];

function addEmojiToGroup(groupIndex: number, emoji: IEmoji) {
  emojiGroups[groupIndex].emojis.push(emoji);
}

function getGroupIndex(emoji: IEmoji): number | undefined {
  if (emoji.group === 0 || emoji.group === 1) return 0;
  if (emoji.group === 3) return 1;
  if (emoji.group === 4) return 2;
  if (emoji.group === 6) return 3;
  if (emoji.group === 5) return 4;
  if (emoji.group === 7) return 5;
  if (emoji.group === 8 || typeof emoji.group === 'undefined') return 6;
  if (emoji.group === 9) return 7;
  return undefined;
}

emojisData.forEach((data) => {
  if (!isDrawnEmoji(data.hexcode)) return;
  const emoji = data.skins
    ? { ...data, skins: data.skins.filter((skin) => isDrawnEmoji(skin.hexcode)) }
    : data;
  const myShortCodes = getShortcodesFor(emoji.hexcode);
  if (!myShortCodes) return;
  if (Array.isArray(myShortCodes) && myShortCodes.length === 0) return;

  const shortcode = Array.isArray(myShortCodes) ? myShortCodes[0] : myShortCodes;
  const aliases = RENAMED_SHORTCODES[emoji.hexcode];
  let shortcodes = Array.isArray(myShortCodes) ? myShortCodes : emoji.shortcodes;
  if (aliases) shortcodes = [...(shortcodes ?? [shortcode]), ...aliases];

  const em: IEmoji = {
    ...emoji,
    shortcode,
    shortcodes,
  };

  const groupIndex = getGroupIndex(em);
  if (groupIndex !== undefined) {
    addEmojiToGroup(groupIndex, em);
    emojis.push(em);
  }
});
