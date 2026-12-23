import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import {
  IImageInfo,
  IThumbnailContent,
  MATRIX_IMAGE_ANIMATED_PROPERTY_NAME,
} from '../../../../types/matrix/common';
import { asksForMadeThumbnail } from '../../../utils/media/madeThumbnail';
import { isAnimatedImageSource } from '../../../utils/mimeTypes';
import type { PictureFile } from './usePicture';

/** A small copy a tile asks of the homeserver. */
export type ImageThumbnailPreference = {
  width: number;
  height: number;
  resizeMethod: 'scale';
};

export type PictureInfo = IImageInfo & IThumbnailContent;

/** The still copy asked for in place of what moves, where small copies are turned off. */
const STILL_COPY: ImageThumbnailPreference = { width: 300, height: 400, resizeMethod: 'scale' };

const MOVING_BYTES = 8 * 1024 * 1024;
const MOVING_PIXELS = 20_000_000;

const saysItMoves = (info: IImageInfo | undefined, name?: string, mimeType?: string): boolean =>
  isAnimatedImageSource(name, mimeType) ||
  info?.is_animated === true ||
  info?.[MATRIX_IMAGE_ANIMATED_PROPERTY_NAME] === true;

/** Whether a picture that moves is, by what its message says, small enough to do so in a message. */
const lightEnough = ({ size, w, h }: IImageInfo): boolean =>
  typeof size === 'number' &&
  size > 0 &&
  size <= MOVING_BYTES &&
  typeof w === 'number' &&
  typeof h === 'number' &&
  w > 0 &&
  h > 0 &&
  w * h <= MOVING_PIXELS;

type Picture = {
  name: string;
  /** Its `mxc:` address. */
  url: string;
  mimeType?: string;
  encInfo?: EncryptedAttachmentInfo;
  info?: PictureInfo;
};

type Circumstances = {
  /** The address of a file, or of a copy of it in this size. */
  address: (mxc: string, copy?: ImageThumbnailPreference) => string | null;
  preference?: ImageThumbnailPreference;
  /** The device was set to show less motion. */
  reducedMotion: boolean;
  /** The host makes small copies of encrypted pictures. */
  madeHere: boolean;
};

type PicturePlan = {
  /** The files it can be shown from, the one it is best shown from first. */
  files: PictureFile[];
  animated: boolean;
  /** It moves in the message, by itself or, with less motion, under the pointer. */
  moves: boolean;
};

/** What a picture in a message is loaded from. */
export const planPicture = (
  { name, url, mimeType, encInfo, info }: Picture,
  { address, preference, reducedMotion, madeHere }: Circumstances
): PicturePlan => {
  const files: PictureFile[] = [];
  const add = (
    mxc: unknown,
    file: Omit<PictureFile, 'src'>,
    copy?: ImageThumbnailPreference
  ): void => {
    const src = typeof mxc === 'string' ? address(mxc, copy) : null;
    if (src) files.push({ src, ...file });
  };

  const own = info?.thumbnail_info;
  const ownMimeType = typeof own?.mimetype === 'string' ? own.mimetype : undefined;
  const hasOwn = !!info?.thumbnail_file || !!info?.thumbnail_url;
  const ownMoves = hasOwn && saysItMoves(own, undefined, ownMimeType);

  const animated = saysItMoves(info, name, mimeType);
  const light = !!info && lightEnough(info);
  const asItself = animated && light && !reducedMotion && !ownMoves;

  if (!asItself) {
    const sealed = info?.thumbnail_file;
    if (sealed) add(sealed.url, { encInfo: sealed, mimeType: ownMimeType, small: true });
    else add(info?.thumbnail_url, { mimeType: ownMimeType, small: true });

    const copy = preference ?? (animated ? STILL_COPY : undefined);
    const made = asksForMadeThumbnail({
      encrypted: !!encInfo,
      madeHere,
      showOriginal: false,
      failed: false,
    });
    if (copy && (!encInfo || made)) add(url, { encInfo, mimeType, small: true }, copy);
  }
  add(url, { encInfo, mimeType, small: false });

  return { files, animated, moves: light || ownMoves };
};
