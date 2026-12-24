import { PackImage, ImageUsage } from '../../plugins/custom-emoji/types';
import { inspectPackMedia } from './inspectPackMedia';
import { withoutPlace } from './withoutPlace';
import { compressStillImage } from './compression/compressImage';
import { ImageClassification } from './compression/types';
import { QUALITY_PRESETS } from './compression/constants';
import { AnimatedThumbnailWorkerClient } from '../../workers/AnimatedThumbnailWorkerClient';
import {
  acceptPackCandidate,
  packMediaTargets,
  PACK_JOB_TIMEOUT_MS,
  PACK_MAX_INPUT_BYTES,
  PACK_MAX_PIXELS,
  PACK_MAX_FRAME_PIXELS,
} from './packMediaPolicy';

export type PreparedPackMedia = {
  file: File;
  info: NonNullable<PackImage['info']>;
  thumbnail?: { file: File; info: NonNullable<PackImage['info']> };
  originalSize: number;
  outcome: 'optimized' | 'efficient' | 'original';
  reason?: string;
};

export type PackPreparationOptions = {
  usage?: ImageUsage[] | 'avatar';
  optimize: boolean;
  signal: AbortSignal;
  // Shared preparation policy for consumers that publish only a canonical MXC.
  targets?: { original: number; preview: number };
  generatePreview?: boolean;
};

// Serialize expensive work across uploads, avatars, and existing-pack jobs.
let preparationQueue: Promise<unknown> = Promise.resolve();

const imageInfo = (file: File, c: ImageClassification): PreparedPackMedia['info'] => ({
  w: c.width,
  h: c.height,
  size: file.size,
  mimetype: c.mimeType || file.type,
  ...(c.format === 'unknown' || c.format === 'avif' || c.format === 'heic'
    ? {}
    : {
        is_animated: c.animated,
      }),
});

const encode = async (
  file: File,
  classification: ImageClassification,
  maxLongEdge: number,
  signal: AbortSignal
): Promise<{ file: File; info: PreparedPackMedia['info'] }> => {
  signal.throwIfAborted();
  if (classification.animated) {
    const client = new AnimatedThumbnailWorkerClient(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: () => void = () => undefined;
    try {
      const interrupted = new Promise<never>((_, reject) => {
        abort = () => {
          client.terminate();
          reject(signal.reason ?? new DOMException('Canceled', 'AbortError'));
        };
        signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => {
          client.terminate();
          reject(new Error('Optimization timed out'));
        }, PACK_JOB_TIMEOUT_MS);
      });
      const result = await Promise.race([
        client.compress('pack', file, {
          maxLongEdge,
          quality: QUALITY_PRESETS.balanced.animatedWebp,
          preserveAnimation: true,
        }),
        interrupted,
      ]);
      signal.throwIfAborted();
      if (result.status !== 'success' || !result.blob || !result.width || !result.height) {
        throw new Error(result.reason ?? 'Animation could not be optimized');
      }
      const output = new File([result.blob], `${file.name.replace(/\.[^.]+$/, '')}.webp`, {
        type: 'image/webp',
      });
      return {
        file: output,
        info: {
          ...imageInfo(output, classification),
          mimetype: output.type,
          w: result.width,
          h: result.height,
        },
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      client.terminate();
    }
  }
  // Keep graphic artwork and every alpha-bearing format on the PNG path.
  const graphic = classification.format !== 'jpeg';
  const result = await compressStillImage(
    file,
    graphic ? { ...classification, category: 'transparent' } : classification,
    {
      preset: 'balanced',
      resolutionRedFlag: false,
      maxLongEdge,
      transparentMode: 'png',
    }
  );
  signal.throwIfAborted();
  const output = result.blob as File;
  return {
    file: output,
    info: {
      ...imageInfo(output, classification),
      mimetype: output.type,
      w: result.width,
      h: result.height,
    },
  };
};

const prepare = async (
  source: File,
  options: PackPreparationOptions
): Promise<PreparedPackMedia> => {
  const { signal, optimize } = options;
  signal.throwIfAborted();
  // First of all: whatever is decided below may keep the file as it is.
  const file = await withoutPlace(source);
  signal.throwIfAborted();
  let result: PreparedPackMedia = {
    file,
    info: { size: file.size, mimetype: file.type },
    originalSize: source.size,
    outcome: 'original',
  };
  if (file.size > PACK_MAX_INPUT_BYTES)
    return { ...result, reason: 'File exceeds preparation budget' };
  try {
    const classification = inspectPackMedia(new Uint8Array(await file.arrayBuffer()), file.type);
    signal.throwIfAborted();
    result.info = imageInfo(file, classification);
    if (!optimize) return result;
    if (!['jpeg', 'png', 'gif', 'webp'].includes(classification.format)) {
      return { ...result, reason: 'The format is not one to compress' };
    }
    if (classification.excluded) {
      return { ...result, reason: 'Original retained to preserve its embedded data' };
    }
    const pixels = (classification.width ?? 0) * (classification.height ?? 0);
    if (!pixels || (classification.animated && !classification.frameCount)) {
      return { ...result, reason: 'The picture has no known size' };
    }
    if (
      pixels > PACK_MAX_PIXELS ||
      (classification.animated && pixels * (classification.frameCount ?? 0) > PACK_MAX_FRAME_PIXELS)
    ) {
      return { ...result, reason: 'Image exceeds safe decoding budget' };
    }
    const targets = options.targets ?? packMediaTargets(options.usage);
    const candidate = await encode(file, classification, targets.original, signal);
    if (
      acceptPackCandidate(
        file.size,
        candidate.file.size,
        pixels,
        candidate.info.w! * candidate.info.h!
      )
    ) {
      result = { ...result, ...candidate, outcome: 'optimized' };
    } else result.outcome = 'efficient';
    if (
      options.generatePreview !== false &&
      Math.max(result.info.w ?? 0, result.info.h ?? 0) > targets.preview
    ) {
      // Encode previews from the source, avoiding a second lossy generation.
      try {
        const thumbnail = await encode(file, classification, targets.preview, signal);
        if (
          thumbnail.file.size < result.file.size &&
          result.file.size - thumbnail.file.size >= 1024
        ) {
          result.thumbnail = thumbnail;
        }
      } catch (error) {
        signal.throwIfAborted();
        result.reason = error instanceof Error ? error.message : 'Preview unavailable';
      }
    }
    return result;
  } catch (error) {
    signal.throwIfAborted();
    return { ...result, reason: error instanceof Error ? error.message : 'Original retained' };
  }
};

export const preparePackMedia = (
  file: File,
  options: PackPreparationOptions
): Promise<PreparedPackMedia> => {
  const job = preparationQueue.then(() => prepare(file, options));
  preparationQueue = job.catch(() => undefined);
  return job;
};
