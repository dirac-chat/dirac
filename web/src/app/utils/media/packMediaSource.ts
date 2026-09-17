import type { PackImage } from '../../plugins/custom-emoji/types';
import { MATRIX_IMAGE_ANIMATED_PROPERTY_NAME } from '../../../types/matrix/common';
import { packVariantKey } from './packMediaRegistry';
import { isPathologicalResolution } from './animatedImage';

export type PackMediaSource = {
  mxc: string;
  size?: number;
  animated: boolean;
  diskKey: string;
  original: boolean;
};
export const packSourceSize = (size: number, dpr: number) => {
  const pixels = size * Math.min(2, Math.max(1, dpr));
  return [64, 128, 320, 512].find((bucket) => bucket >= pixels) ?? 512;
};
export const packIsAnimated = (info?: PackImage['info']): boolean | undefined => {
  if (typeof info?.is_animated === 'boolean') return info.is_animated;
  if (typeof info?.[MATRIX_IMAGE_ANIMATED_PROPERTY_NAME] === 'boolean')
    return info[MATRIX_IMAGE_ANIMATED_PROPERTY_NAME];
  if (info?.mimetype === 'image/gif' || info?.mimetype === 'image/apng') return true;
  if (info?.mimetype === 'image/jpeg') return false;
  return undefined;
};
export const packMediaSources = (
  mxc: string,
  info: PackImage['info'],
  size: number,
  animated: boolean
): PackMediaSource[] => {
  const original: PackMediaSource = { mxc, diskKey: mxc, original: true, animated };
  const sources: PackMediaSource[] = [];
  const small =
    typeof info?.size === 'number' &&
    info.size <= 2 * 1024 * 1024 &&
    !isPathologicalResolution(info.w, info.h);
  const dimensionsFit = !!info?.w && !!info?.h && Math.max(info.w, info.h) <= size;
  if (small && dimensionsFit && (animated || packIsAnimated(info) === false))
    sources.push(original);
  const thumb = info?.thumbnail_url;
  const thumbSize = Math.max(info?.thumbnail_info?.w ?? size, info?.thumbnail_info?.h ?? size);
  if (
    thumb?.startsWith('mxc://') &&
    thumb !== mxc &&
    thumbSize >= size &&
    (animated || packIsAnimated(info?.thumbnail_info) !== true)
  ) {
    sources.push({ mxc: thumb, diskKey: thumb, original: false, animated });
  }
  // Known small animations stay animated even on servers that cannot thumbnail them.
  if (small && packIsAnimated(info) === true && animated && !sources.length) sources.push(original);
  // Servers answer thumbnail requests with still images, so an emoji whose
  // metadata cannot rule out animation always needed the original as well.
  // Ask for a bounded original first and let one request settle both the
  // picture and its animation. The server thumbnail remains the fallback for
  // originals that are too large, missing or undecodable. Pack-authored
  // thumbnails and known-still or oversized originals keep the thumbnail first.
  const boundedOriginal =
    info?.size === undefined ||
    (info.size <= 2 * 1024 * 1024 && !isPathologicalResolution(info.w, info.h));
  if (animated && packIsAnimated(info) === undefined && boundedOriginal && !sources.length)
    sources.push(original);
  sources.push({
    mxc,
    size,
    animated,
    diskKey: packVariantKey(mxc, size, animated),
    original: false,
  });
  if (!sources.includes(original) && (animated || packIsAnimated(info) !== true))
    sources.push(original);
  return sources;
};
