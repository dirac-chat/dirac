import {
  AnimatedImageInspection,
  AnimatedThumbnailPrepResult,
} from './animatedThumbnailTypes';

export const ANIMATED_THUMBNAIL_MIME_TYPE = 'image/webp';
export const ANIMATED_THUMBNAIL_MAX_FPS = 16;
export const ANIMATED_THUMBNAIL_SOFT_TARGET_BYTES = 700 * 1024;
export const ANIMATED_THUMBNAIL_HARD_TARGET_BYTES = 1536 * 1024;
export const ANIMATED_THUMBNAIL_MAX_ACCEPTABLE_BYTES = 4 * 1024 * 1024;
export const ANIMATED_THUMBNAIL_OUTPUT_MAX_WIDTH = 600;
export const ANIMATED_THUMBNAIL_OUTPUT_MAX_HEIGHT = 800;
export const ANIMATED_THUMBNAIL_WAIT_GRACE_MS = 10_000;
export const ANIMATED_THUMBNAIL_WAIT_EXTENSION_MS = 3_000;

export type AnimatedThumbnailDecision =
  | {
      kind: 'animated';
      reason: string;
    }
  | {
      kind: 'static';
      reason: string;
    }
  | {
      kind: 'none';
      reason: string;
    };

export const getAnimatedThumbnailDimensions = (
  width: number,
  height: number
): [number, number] => {
  let targetWidth = width;
  let targetHeight = height;

  if (targetHeight > ANIMATED_THUMBNAIL_OUTPUT_MAX_HEIGHT) {
    targetWidth = Math.max(
      1,
      Math.round(targetWidth * (ANIMATED_THUMBNAIL_OUTPUT_MAX_HEIGHT / targetHeight))
    );
    targetHeight = ANIMATED_THUMBNAIL_OUTPUT_MAX_HEIGHT;
  }
  if (targetWidth > ANIMATED_THUMBNAIL_OUTPUT_MAX_WIDTH) {
    targetHeight = Math.max(
      1,
      Math.round(targetHeight * (ANIMATED_THUMBNAIL_OUTPUT_MAX_WIDTH / targetWidth))
    );
    targetWidth = ANIMATED_THUMBNAIL_OUTPUT_MAX_WIDTH;
  }

  return [targetWidth, targetHeight];
};

export const isRunningAnimatedThumbnailPrep = (result?: AnimatedThumbnailPrepResult): boolean =>
  result?.status === 'queued' ||
  result?.status === 'detecting' ||
  result?.status === 'generating';

export const isAnimatedThumbnailPrepFinal = (result?: AnimatedThumbnailPrepResult): boolean =>
  result?.status === 'success' ||
  result?.status === 'failed' ||
  result?.status === 'cancelled' ||
  result?.status === 'idle';

const isBelowAnimatedThumbnailAbsoluteThreshold = (
  inspection: AnimatedImageInspection
): boolean => inspection.animated && inspection.size < ANIMATED_THUMBNAIL_MAX_ACCEPTABLE_BYTES;

const shouldSkipThumbnailWhenGenerationUnavailable = (
  inspection: AnimatedImageInspection
): boolean =>
  isBelowAnimatedThumbnailAbsoluteThreshold(inspection) && !inspection.pathologicallyLarge;

export const decideAnimatedThumbnailOutcome = (
  original: AnimatedImageInspection,
  prep: AnimatedThumbnailPrepResult
): AnimatedThumbnailDecision => {
  const skipThumbnail = shouldSkipThumbnailWhenGenerationUnavailable(original);

  if (prep.status === 'success' && typeof prep.size === 'number') {
    if (prep.size > ANIMATED_THUMBNAIL_MAX_ACCEPTABLE_BYTES) {
      if (skipThumbnail) {
        return {
          kind: 'none',
          reason: 'animated result exceeded the maximum acceptable size and the original is still below the absolute threshold',
        };
      }
      return {
        kind: 'static',
        reason: 'animated result exceeded the maximum acceptable size',
      };
    }

    if (prep.size >= original.size && skipThumbnail) {
      return {
        kind: 'none',
        reason: 'animated result did not beat the reasonable original size',
      };
    }

    return {
      kind: 'animated',
      reason:
        prep.size <= ANIMATED_THUMBNAIL_HARD_TARGET_BYTES
          ? 'animated result is within the normal hard cap'
          : 'animated result requires the extended animated acceptance cap',
    };
  }

  if (skipThumbnail) {
    return {
      kind: 'none',
      reason: 'animated generation was unavailable but the original is still below the absolute threshold',
    };
  }

  return {
    kind: 'static',
    reason: 'animated generation failed for an original that still needs a thumbnail',
  };
};
