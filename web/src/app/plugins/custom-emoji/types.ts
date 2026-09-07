import { IImageInfo, IThumbnailContent } from '../../../types/matrix/common';

// https://github.com/Sorunome/matrix-doc/blob/soru/emotes/proposals/2545-emotes.md

/**
 * im.ponies.emote_rooms content
 */
export type PackStateKeyToObject = Record<string, object>;
export type RoomIdToStateKey = Record<string, PackStateKeyToObject>;
export type EmoteRoomsContent = {
  rooms?: RoomIdToStateKey;
};

/**
 * Pack
 */
export enum ImageUsage {
  Emoticon = 'emoticon',
  Sticker = 'sticker',
}

export type PackImage = {
  [key: string]: unknown;
  url: string;
  body?: string;
  usage?: ImageUsage[];
  info?: IImageInfo & IThumbnailContent;
};

export type PackImages = Record<string, PackImage>;

export type PackMeta = {
  [key: string]: unknown;
  display_name?: string;
  avatar_url?: string;
  attribution?: string;
  usage?: ImageUsage[];
};

export type PackContent = {
  [key: string]: unknown;
  pack?: PackMeta;
  images?: PackImages;
};
