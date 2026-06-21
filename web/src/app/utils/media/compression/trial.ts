// Dispatches a single compression "trial" to the right engine: canvas for still
// images, the animated worker for GIF/APNG/animated-WebP. Returns the compressed
// File plus the action breakdown; the caller applies the gain-gate.

import { AnimatedThumbnailWorkerClient } from '../../../workers/AnimatedThumbnailWorkerClient';
import { compressStillImage } from './compressImage';
import { ANIMATED_COMPRESS_MAX_LONG_EDGE, QUALITY_PRESETS } from './constants';
import { CompressionAction, CompressionOptions, ImageClassification } from './types';

export type CompressionTrialResult = {
  file: File;
  width: number;
  height: number;
  action: CompressionAction;
};

const renameForWebp = (name: string): string => {
  const base = name.replace(/\.[^./\\]+$/, '') || 'image';
  return `${base}.webp`;
};

export const runCompressionTrial = async (
  file: File,
  classification: ImageClassification,
  options: CompressionOptions,
  jobId: string
): Promise<CompressionTrialResult> => {
  if (classification.category === 'animated') {
    const quality = QUALITY_PRESETS[options.preset].animatedWebp;
    const maxLongEdge = ANIMATED_COMPRESS_MAX_LONG_EDGE;
    // One fresh worker per job, terminated when done. The wasm encoder's heap
    // only ever grows (never shrinks), so reusing a worker across jobs would
    // accumulate until it hits the 2 GiB cap and aborts. Per-job termination
    // fully reclaims it — every job starts clean.
    const client = new AnimatedThumbnailWorkerClient(() => undefined);
    try {
      const result = await client.compress(jobId, file, { quality, maxLongEdge });
      if (result.status !== 'success' || !result.blob || !result.width || !result.height) {
        throw new Error(result.reason || 'Animated compression failed');
      }
      const out = new File([result.blob], renameForWebp(file.name), { type: 'image/webp' });
      const downscaled =
        classification.width && classification.width !== result.width
          ? { width: classification.width, height: classification.height ?? result.height }
          : undefined;
      return {
        file: out,
        width: result.width,
        height: result.height,
        action: {
          category: 'animated',
          formatFrom: classification.format,
          formatTo: 'webp',
          webpQuality: quality,
          resizedFrom: downscaled,
          resizedTo: downscaled ? { width: result.width, height: result.height } : undefined,
        },
      };
    } finally {
      client.terminate();
    }
  }

  const result = await compressStillImage(file, classification, options);
  return {
    file: result.blob as File,
    width: result.width,
    height: result.height,
    action: result.action,
  };
};
