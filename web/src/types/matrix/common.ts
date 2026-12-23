import type { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';

export const MATRIX_BLUR_HASH_PROPERTY_NAME = 'xyz.amorgan.blurhash';
/** Read in older messages only: new ones say `is_animated`. */
export const MATRIX_IMAGE_ANIMATED_PROPERTY_NAME = 'page.codeberg.everypizza.animated';
export const MATRIX_SPOILER_PROPERTY_NAME = 'page.codeberg.everypizza.msc4193.spoiler';
export const MATRIX_SPOILER_REASON_PROPERTY_NAME =
  'page.codeberg.everypizza.msc4193.spoiler.reason';

export type IFileInfo = {
  mimetype?: string;
  size?: number;
};

export type IAudioInfo = IFileInfo & {
  /** In milliseconds. */
  duration?: number;
};

export type IVideoInfo = IAudioInfo & {
  w?: number;
  h?: number;
};

export type IImageInfo = IFileInfo & {
  w?: number;
  h?: number;
  is_animated?: boolean;
  [MATRIX_IMAGE_ANIMATED_PROPERTY_NAME]?: boolean;
  [MATRIX_BLUR_HASH_PROPERTY_NAME]?: string;
};

/** An encrypted file: where it is, and what decrypts it. */
export type IEncryptedFile = EncryptedAttachmentInfo & {
  url: string;
};

export type IThumbnailContent = {
  thumbnail_url?: string;
  thumbnail_file?: IEncryptedFile;
  thumbnail_info?: IImageInfo;
};

/** A message with a file: at `url`, or in an encrypted room at `file.url`. */
type MediaContent<Type extends string, Info> = {
  msgtype: Type;
  body?: string;
  filename?: string;
  url?: string;
  file?: IEncryptedFile;
  info?: Info;
};

type Spoiler = {
  [MATRIX_SPOILER_PROPERTY_NAME]?: boolean;
  [MATRIX_SPOILER_REASON_PROPERTY_NAME]?: string;
};

export type IImageContent = MediaContent<'m.image', IImageInfo & IThumbnailContent> & Spoiler;
export type IVideoContent = MediaContent<'m.video', IVideoInfo & IThumbnailContent> & Spoiler;
export type IAudioContent = MediaContent<'m.audio', IAudioInfo>;
export type IFileContent = MediaContent<'m.file', IFileInfo & IThumbnailContent>;
