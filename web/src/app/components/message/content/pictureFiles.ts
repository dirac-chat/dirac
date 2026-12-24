import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import {
  IImageInfo,
  IThumbnailContent,
  MATRIX_IMAGE_ANIMATED_PROPERTY_NAME,
} from '../../../../types/matrix/common';
import type { MediaFailureCause } from '../../../utils/diagnostics';
import { asksForMadeThumbnail } from '../../../utils/media/madeThumbnail';
import { isAnimatedImageSource, normalizeMimeType } from '../../../utils/mimeTypes';

/** A file a picture can be shown from. */
export type PictureFile = {
  /** Its address, or null where the message gives none that can be asked. */
  src: string | null;
  encInfo?: EncryptedAttachmentInfo;
  mimeType?: string;
  /**
   * The small picture its sender made (`own`), a small copy that is asked for
   * (`copy`), or the picture as it was sent (`whole`).
   */
  kind: 'own' | 'copy' | 'whole';
};

/** A small copy a tile asks of the homeserver. */
export type ImageThumbnailPreference = {
  width: number;
  height: number;
  resizeMethod: 'scale';
};

export type PictureInfo = IImageInfo & IThumbnailContent;

const MOVING_BYTES = 8 * 1024 * 1024;
const MOVING_PIXELS = 20_000_000;

/** What a message says of whether its picture moves, or else what the name and type tell. */
const saysItMoves = (info: PictureInfo, name: string, mimeType?: string): boolean =>
  info.is_animated ??
  (!!info[MATRIX_IMAGE_ANIMATED_PROPERTY_NAME] || isAnimatedImageSource(name, mimeType));

/** Whether a picture that moves is small enough to do so in a message, as far as that is said. */
const lightEnough = ({ size, w, h }: PictureInfo): boolean => {
  if (typeof size !== 'number' || size > MOVING_BYTES) return false;
  return typeof w !== 'number' || typeof h !== 'number' || w * h <= MOVING_PIXELS;
};

/** Types whose pictures never move. */
const STILL_TYPES = ['image/jpeg', 'image/png'];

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
  /** Small pictures are shown in the place of large ones, of this size. */
  preference?: ImageThumbnailPreference;
  /** The device was set to show less motion. */
  reducedMotion: boolean;
  /** The host makes small copies of encrypted pictures; undefined while it has not said. */
  madeHere: boolean | undefined;
};

type PicturePlan = {
  /** The files it is shown from: the first, or where that one gives way, the next. */
  files: PictureFile[];
  animated: boolean;
  /** Which files these are is not known before the host has said what it makes. */
  waits: boolean;
};

/** What a picture in a message is loaded from. */
export const planPicture = (
  { name, url, mimeType, encInfo, info = {} }: Picture,
  { address, preference, reducedMotion, madeHere }: Circumstances
): PicturePlan => {
  const animated = saysItMoves(info, name, mimeType);
  const moves = animated && !reducedMotion && lightEnough(info);

  const { thumbnail_file: sealed, thumbnail_url: plain, thumbnail_info: about } = info;
  const ownUrl: unknown = sealed?.url ?? plain;
  const hasOwn = typeof ownUrl === 'string';

  const files: PictureFile[] = [];
  if (preference) {
    const ownType = about?.mimetype;
    // A small picture that stands still is no stand-in for one that moves.
    if (hasOwn && !(moves && STILL_TYPES.includes(normalizeMimeType(ownType) ?? ''))) {
      files.push({
        src: address(ownUrl),
        encInfo: sealed,
        mimeType: typeof ownType === 'string' ? ownType : mimeType,
        kind: 'own',
      });
    }
    const made = asksForMadeThumbnail({
      encrypted: !!encInfo,
      madeHere: madeHere === true,
      showOriginal: moves,
      failed: false,
    });
    if (made || (!encInfo && !moves)) {
      files.push({ src: address(url, preference), encInfo, mimeType, kind: 'copy' });
    }
  }
  files.push({ src: address(url), encInfo, mimeType, kind: 'whole' });

  return { files, animated, waits: !!encInfo && !hasOwn && madeHere === undefined };
};

/**
 * Whether the next file is shown when this one failed. The sender's own small
 * picture does so only if it is none. A copy does always, as nobody may be able
 * to make it, unless the picture is too large to be shown at all.
 */
export const givesWay = ({ kind }: PictureFile, cause: MediaFailureCause): boolean =>
  (kind === 'own' && cause === 'not-a-picture') || (kind === 'copy' && cause !== 'too-large');
