import type { IImageInfo, IThumbnailContent } from '../../../types/matrix/common';

// Emoji and sticker packs as they are written in rooms and in account data
// (MSC2545). Any client may write them: these types say what is expected, and
// `ImagePack.ts` and `packContent.ts` read what is really there.

/** What an image may be used for. */
export enum ImageUsage {
  Emoticon = 'emoticon',
  Sticker = 'sticker',
}

export type PackImage = {
  /** An `mxc://` address. */
  url: string;
  /** What the image shows, in words. */
  body?: string;
  usage?: ImageUsage[];
  info?: IImageInfo & IThumbnailContent;
  [field: string]: unknown;
};

/** The images of a pack by their shortcodes. */
export type PackImages = Record<string, PackImage>;

/** What a pack says of itself, and of those of its images that say nothing. */
export type PackMeta = {
  display_name?: string;
  avatar_url?: string;
  attribution?: string;
  usage?: ImageUsage[];
  [field: string]: unknown;
};

/** The content of `im.ponies.room_emotes` and `im.ponies.user_emotes`. */
export type PackContent = {
  pack?: PackMeta;
  images?: PackImages;
  [field: string]: unknown;
};

export type PackStateKeyToObject = Record<string, object>;
export type RoomIdToStateKey = Record<string, PackStateKeyToObject>;

/** The content of `im.ponies.emote_rooms`: the packs enabled everywhere. */
export type EmoteRoomsContent = {
  rooms?: RoomIdToStateKey;
};
