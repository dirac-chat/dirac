import { ImageUsage } from '../../plugins/custom-emoji/types';

export const PACK_MAX_INPUT_BYTES = 64 * 1024 * 1024;
export const PACK_MAX_PIXELS = 24_000_000;
export const PACK_MAX_FRAME_PIXELS = 64_000_000;
export const PACK_JOB_TIMEOUT_MS = 30_000;

export const packMediaTargets = (usage?: ImageUsage[] | 'avatar') => {
  if (usage === 'avatar') return { original: 256, preview: 256 };
  if (usage?.length === 1 && usage[0] === ImageUsage.Emoticon) {
    return { original: 256, preview: 128 };
  }
  return { original: 512, preview: usage?.length === 1 ? 320 : 128 };
};

export const acceptPackCandidate = (
  originalBytes: number,
  candidateBytes: number,
  sourcePixels: number,
  candidatePixels: number
): boolean =>
  candidateBytes < originalBytes &&
  ((candidateBytes <= originalBytes * 0.9 && originalBytes - candidateBytes >= 4096) ||
    (sourcePixels > 0 && candidatePixels > 0 && candidatePixels <= sourcePixels / 4));

// GIF stores repeats after the first play; WebP stores total plays (0 = forever).
export const gifRepeatsToWebpPlays = (repeats?: number): number => {
  if (repeats === undefined) return 1;
  if (repeats === 0) return 0;
  if (repeats >= 65535) throw new Error('Loop count cannot be represented losslessly');
  return repeats + 1;
};

export const preservedFrameDuration = (duration?: number): number => {
  if (!duration || !Number.isFinite(duration) || duration <= 0 || duration > 0xffffff) {
    throw new Error('Frame timing cannot be preserved');
  }
  return Math.round(duration);
};

// Preserve GIF playback as seen in the browser, including implicit delays.
// Blink's DeferredImageDecoder::FrameDurationAtIndex (matching Firefox) displays
// zero/missing and 10 ms delays for 100 ms. gifuct already defaults zero to 100,
// but leaves missing GCE delays undefined and explicit 10 ms delays unchanged.
export const displayedGifFrameDuration = (duration?: number): number => {
  if (duration === undefined || (duration >= 0 && duration <= 10)) return 100;
  return preservedFrameDuration(duration);
};
