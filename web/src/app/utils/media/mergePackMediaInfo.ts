import type { PackImage } from '../../plugins/custom-emoji/types';
import {
  MATRIX_BLUR_HASH_PROPERTY_NAME,
  MATRIX_IMAGE_ANIMATED_PROPERTY_NAME,
} from '../../../types/matrix/common';

// Replace properties derived from the encoded bytes, preserving unrelated
// extension metadata (e.g. licensing) even when optimization changes the MXC.
export const mergePackMediaInfo = (
  existing: PackImage['info'],
  replacement: PackImage['info'],
  sameOriginal: boolean
): PackImage['info'] => {
  const retained: Record<string, unknown> = { ...existing };
  if (!sameOriginal) {
    [
      'w',
      'h',
      'size',
      'mimetype',
      'is_animated',
      MATRIX_IMAGE_ANIMATED_PROPERTY_NAME,
      MATRIX_BLUR_HASH_PROPERTY_NAME,
      'thumbnail_url',
      'thumbnail_file',
      'thumbnail_info',
    ].forEach((key) => {
      delete retained[key];
    });
  }
  return { ...retained, ...replacement };
};
