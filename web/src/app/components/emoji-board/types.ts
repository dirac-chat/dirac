export enum EmojiBoardTab {
  Emoji = 'Emoji',
  Sticker = 'Sticker',
}

/** What an item of the board is, as its element says it. */
export enum EmojiType {
  Emoji = 'emoji',
  CustomEmoji = 'customEmoji',
  Sticker = 'sticker',
}

export type EmojiItemInfo = {
  type: EmojiType;
  /** The emoji itself, or the `mxc://` address of its picture. */
  data: string;
  shortcode: string;
  label: string;
};
