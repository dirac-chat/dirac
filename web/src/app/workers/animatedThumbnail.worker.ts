/* eslint-disable no-restricted-globals, no-await-in-loop, no-console, no-param-reassign, no-continue, no-restricted-syntax, prefer-destructuring, @typescript-eslint/no-explicit-any */

import { ParsedFrame, decompressFrames, parseGIF } from 'gifuct-js';
import * as UPNG from 'upng-js';

import {
  inspectAnimatedImageBytes,
  shouldAttemptAnimatedThumbnailPreparation,
} from '../utils/media/animatedImage';
import { animatedWebpCodec, AnimatedWebpFrame } from '../utils/media/codecs/animatedWebpCodec';
import {
  ANIMATED_THUMBNAIL_HARD_TARGET_BYTES,
  ANIMATED_THUMBNAIL_MAX_ACCEPTABLE_BYTES,
  ANIMATED_THUMBNAIL_MAX_FPS,
  ANIMATED_THUMBNAIL_MIME_TYPE,
  ANIMATED_THUMBNAIL_SOFT_TARGET_BYTES,
  getAnimatedThumbnailDimensions,
} from '../utils/media/animatedThumbnailPolicy';
import {
  AnimatedThumbnailDecoder,
  AnimatedThumbnailPrepResult,
} from '../utils/media/animatedThumbnailTypes';
import {
  AnimatedThumbnailWorkerRequest,
  AnimatedThumbnailWorkerResponse,
} from './animatedThumbnail.types';

type DecodedAnimation = {
  frames: AnimatedWebpFrame[];
  width: number;
  height: number;
  loopCount?: number;
  decoder: AnimatedThumbnailDecoder;
};

type EncodedAttempt = {
  width: number;
  height: number;
  fps: number;
  quality: number;
  size: number;
  bytes: Uint8Array;
};

const cancelledJobs = new Set<string>();
const MIN_FRAME_DURATION_MS = 10;
const DEFAULT_FRAME_DURATION_MS = 100;
const QUALITY_STEPS = [85, 75, 65, 55, 45];
const FPS_STEPS = [ANIMATED_THUMBNAIL_MAX_FPS, 12, 10, 8, 6];
const DIMENSION_SCALES = [1, 0.85, 0.7];
const CANCELLED_ERROR = 'animated-thumbnail-cancelled';

const worker = self as DedicatedWorkerGlobalScope;

const postMessageToMain = (message: AnimatedThumbnailWorkerResponse) => {
  worker.postMessage(message);
};

const postUpdate = (
  jobId: string,
  result: AnimatedThumbnailPrepResult,
  inspection?: ReturnType<typeof inspectAnimatedImageBytes>
) => {
  postMessageToMain({
    type: 'update',
    jobId,
    result,
    inspection,
  });
};

const postComplete = (
  jobId: string,
  result: AnimatedThumbnailPrepResult,
  inspection?: ReturnType<typeof inspectAnimatedImageBytes>
) => {
  postMessageToMain({
    type: 'complete',
    jobId,
    result,
    inspection,
  });
};

const now = (): number => Date.now();

const normalizeDuration = (durationMs?: number): number => {
  if (typeof durationMs !== 'number' || Number.isNaN(durationMs) || durationMs <= 0) {
    return DEFAULT_FRAME_DURATION_MS;
  }
  return Math.max(MIN_FRAME_DURATION_MS, Math.round(durationMs));
};

const throwIfCancelled = (jobId: string): void => {
  if (cancelledJobs.has(jobId)) {
    throw new Error(CANCELLED_ERROR);
  }
};

const createPrepResult = (
  status: AnimatedThumbnailPrepResult['status'],
  partial: Partial<AnimatedThumbnailPrepResult> = {}
): AnimatedThumbnailPrepResult => ({
  status,
  updatedAt: now(),
  ...partial,
});

const getOffscreenContext = (canvas: OffscreenCanvas): OffscreenCanvasRenderingContext2D => {
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Failed to acquire worker canvas context');
  return context;
};

const applyGifDisposal = (
  frame: ParsedFrame,
  pixels: Uint8ClampedArray,
  fullWidth: number,
  restoreSnapshot?: Uint8ClampedArray
): Uint8ClampedArray => {
  if (frame.disposalType === 2) {
    const { left, top, width, height } = frame.dims;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const pixelIndex = ((top + y) * fullWidth + left + x) * 4;
        pixels[pixelIndex] = 0;
        pixels[pixelIndex + 1] = 0;
        pixels[pixelIndex + 2] = 0;
        pixels[pixelIndex + 3] = 0;
      }
    }
    return pixels;
  }

  if (frame.disposalType === 3 && restoreSnapshot) {
    return new Uint8ClampedArray(restoreSnapshot);
  }

  return pixels;
};

const blendGifPatch = (
  target: Uint8ClampedArray,
  fullWidth: number,
  frame: ParsedFrame
): Uint8ClampedArray => {
  const output = new Uint8ClampedArray(target);
  const { left, top, width, height } = frame.dims;
  const { patch } = frame;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const patchIndex = (y * width + x) * 4;
      const alpha = patch[patchIndex + 3];
      if (alpha === 0) continue;

      const pixelIndex = ((top + y) * fullWidth + left + x) * 4;
      output[pixelIndex] = patch[patchIndex];
      output[pixelIndex + 1] = patch[patchIndex + 1];
      output[pixelIndex + 2] = patch[patchIndex + 2];
      output[pixelIndex + 3] = alpha;
    }
  }

  return output;
};

const decodeWithGifuct = (data: Uint8Array): DecodedAnimation => {
  const parsed = parseGIF(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  const width = parsed.lsd.width;
  const height = parsed.lsd.height;
  const gifFrames = decompressFrames(parsed, true);

  let pixels = new Uint8ClampedArray(width * height * 4);
  let previousFrame: ParsedFrame | undefined;
  let restoreSnapshot: Uint8ClampedArray | undefined;
  const frames: AnimatedWebpFrame[] = [];

  gifFrames.forEach((frame) => {
    if (previousFrame) {
      pixels = applyGifDisposal(previousFrame, pixels, width, restoreSnapshot);
    }

    restoreSnapshot = frame.disposalType === 3 ? new Uint8ClampedArray(pixels) : undefined;
    pixels = blendGifPatch(pixels, width, frame);

    frames.push({
      rgba: new Uint8Array(pixels),
      width,
      height,
      durationMs: normalizeDuration(frame.delay),
    });

    previousFrame = frame;
  });

  return {
    frames,
    width,
    height,
    decoder: 'gifuct-js',
  };
};

const decodeWithUpng = (data: Uint8Array): DecodedAnimation => {
  const decoded = UPNG.decode(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  const frames = UPNG.toRGBA8(decoded).map((frame, index) => ({
    rgba: new Uint8Array(frame),
    width: decoded.width,
    height: decoded.height,
    durationMs: normalizeDuration(decoded.frames[index]?.delay),
  }));

  return {
    frames,
    width: decoded.width,
    height: decoded.height,
    loopCount: decoded.tabs.acTL?.num_plays,
    decoder: 'upng-js',
  };
};

const decodeWithAnimatedWebp = async (data: Uint8Array): Promise<DecodedAnimation> => {
  const frames = await animatedWebpCodec.decodeAnimation?.(data);
  if (!frames || frames.length === 0) {
    throw new Error('Animated WebP decoder returned no frames');
  }

  return {
    frames: frames.map((frame) => ({
      ...frame,
      durationMs: normalizeDuration(frame.durationMs),
    })),
    width: frames[0].width,
    height: frames[0].height,
    decoder: 'wasm-webp',
  };
};

const decodeWithImageDecoder = async (
  data: Uint8Array,
  mimeType: string
): Promise<DecodedAnimation | undefined> => {
  const WorkerImageDecoder = (self as typeof globalThis & { ImageDecoder?: any }).ImageDecoder;
  if (!WorkerImageDecoder) return undefined;

  const isTypeSupported =
    typeof WorkerImageDecoder.isTypeSupported === 'function'
      ? await WorkerImageDecoder.isTypeSupported(mimeType)
      : true;
  if (!isTypeSupported) return undefined;

  let decoder: any;
  try {
    decoder = new WorkerImageDecoder({
      data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
      type: mimeType,
      preferAnimation: true,
    });
    if (decoder.tracks?.ready) {
      await decoder.tracks.ready;
    }
    const track = decoder.tracks?.selectedTrack;
    const frameCount = track?.frameCount ?? 1;
    if (frameCount <= 1) {
      decoder.close?.();
      return undefined;
    }

    const canvas = new OffscreenCanvas(1, 1);
    const context = getOffscreenContext(canvas);
    const frames: AnimatedWebpFrame[] = [];

    for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
      const decoded = await decoder.decode({ frameIndex, completeFramesOnly: true });
      const image = decoded.image;
      const width = image.displayWidth ?? image.codedWidth ?? track?.displayWidth ?? 1;
      const height = image.displayHeight ?? image.codedHeight ?? track?.displayHeight ?? 1;
      canvas.width = width;
      canvas.height = height;
      context.clearRect(0, 0, width, height);
      context.drawImage(image, 0, 0);
      const rgba = context.getImageData(0, 0, width, height).data;
      frames.push({
        rgba: new Uint8Array(rgba),
        width,
        height,
        durationMs: normalizeDuration(
          typeof image.duration === 'number' ? Math.round(image.duration / 1000) : undefined
        ),
      });
      image.close?.();
    }

    decoder.close?.();

    return {
      frames,
      width: frames[0].width,
      height: frames[0].height,
      loopCount:
        typeof track?.repetitionCount === 'number' ? track.repetitionCount : undefined,
      decoder: 'image-decoder',
    };
  } catch {
    decoder?.close?.();
    return undefined;
  }
};

const decodeAnimation = async (
  jobId: string,
  data: Uint8Array,
  mimeType: string,
  format: ReturnType<typeof inspectAnimatedImageBytes>['format']
): Promise<DecodedAnimation> => {
  throwIfCancelled(jobId);

  const nativeDecoded = await decodeWithImageDecoder(data, mimeType);
  if (nativeDecoded) return nativeDecoded;

  if (format === 'gif') {
    return decodeWithGifuct(data);
  }
  if (format === 'apng') {
    return decodeWithUpng(data);
  }
  if (format === 'webp') {
    return decodeWithAnimatedWebp(data);
  }

  throw new Error(`Unsupported animated image format: ${format}`);
};

const resampleFramesForFps = (
  frames: AnimatedWebpFrame[],
  fps: number
): AnimatedWebpFrame[] => {
  const totalDuration = frames.reduce((total, frame) => total + frame.durationMs, 0);
  if (totalDuration <= 0 || frames.length <= 1) return frames;

  const currentFps = frames.length / (totalDuration / 1000);
  if (currentFps <= fps) return frames;

  const targetFrameDuration = 1000 / fps;
  const result: AnimatedWebpFrame[] = [];
  let groupDuration = 0;
  let groupFrame: AnimatedWebpFrame | undefined;

  frames.forEach((frame) => {
    groupDuration += frame.durationMs;
    groupFrame = frame;
    if (groupDuration >= targetFrameDuration) {
      result.push({
        ...groupFrame,
        durationMs: groupDuration,
      });
      groupDuration = 0;
      groupFrame = undefined;
    }
  });

  if (groupFrame) {
    result.push({
      ...groupFrame,
      durationMs: groupDuration || groupFrame.durationMs,
    });
  }

  return result;
};

const scaleFrames = (
  frames: AnimatedWebpFrame[],
  width: number,
  height: number
): AnimatedWebpFrame[] => {
  if (frames.length === 0) return frames;
  if (frames[0].width === width && frames[0].height === height) return frames;

  const sourceCanvas = new OffscreenCanvas(frames[0].width, frames[0].height);
  const sourceContext = getOffscreenContext(sourceCanvas);
  const targetCanvas = new OffscreenCanvas(width, height);
  const targetContext = getOffscreenContext(targetCanvas);
  targetContext.imageSmoothingEnabled = true;
  targetContext.imageSmoothingQuality = 'high';

  return frames.map((frame) => {
    sourceCanvas.width = frame.width;
    sourceCanvas.height = frame.height;
    sourceContext.putImageData(
      new ImageData(new Uint8ClampedArray(frame.rgba), frame.width, frame.height),
      0,
      0
    );
    targetCanvas.width = width;
    targetCanvas.height = height;
    targetContext.clearRect(0, 0, width, height);
    targetContext.drawImage(sourceCanvas, 0, 0, width, height);
    const rgba = targetContext.getImageData(0, 0, width, height).data;
    return {
      rgba: new Uint8Array(rgba),
      width,
      height,
      durationMs: frame.durationMs,
    };
  });
};

const encodeBestEffortAnimatedThumbnail = async (
  jobId: string,
  decoded: DecodedAnimation,
  startedAt: number
): Promise<EncodedAttempt> => {
  const totalAttempts = DIMENSION_SCALES.length * FPS_STEPS.length * QUALITY_STEPS.length;
  let attemptIndex = 0;
  let bestWithinMax: EncodedAttempt | undefined;
  const [baseWidth, baseHeight] = getAnimatedThumbnailDimensions(decoded.width, decoded.height);

  for (const scale of DIMENSION_SCALES) {
    const width = Math.max(1, Math.round(baseWidth * scale));
    const height = Math.max(1, Math.round(baseHeight * scale));

    for (const fps of FPS_STEPS) {
      const resampledFrames = resampleFramesForFps(decoded.frames, fps);
      const scaledFrames = scaleFrames(resampledFrames, width, height);
      let bestWithinHard: EncodedAttempt | undefined;

      for (const quality of QUALITY_STEPS) {
        throwIfCancelled(jobId);
        attemptIndex += 1;
        postUpdate(
          jobId,
          createPrepResult('generating', {
            startedAt,
            attempted: true,
            decoder: decoded.decoder,
            progress: 0.25 + (attemptIndex / totalAttempts) * 0.7,
            reason: `Encoding animated WebP at q${quality}, ${fps}fps, ${width}x${height}`,
          })
        );

        const bytes = await animatedWebpCodec.encodeAnimation(scaledFrames, width, height, {
          quality,
          loopCount: decoded.loopCount,
        });
        const attempt: EncodedAttempt = {
          width,
          height,
          fps,
          quality,
          size: bytes.byteLength,
          bytes,
        };

        if (
          attempt.size <= ANIMATED_THUMBNAIL_MAX_ACCEPTABLE_BYTES &&
          (!bestWithinMax || attempt.size < bestWithinMax.size)
        ) {
          bestWithinMax = attempt;
        }

        if (attempt.size <= ANIMATED_THUMBNAIL_SOFT_TARGET_BYTES) {
          return attempt;
        }

        if (!bestWithinHard && attempt.size <= ANIMATED_THUMBNAIL_HARD_TARGET_BYTES) {
          bestWithinHard = attempt;
        }
      }

      if (bestWithinHard) {
        return bestWithinHard;
      }
    }
  }

  if (bestWithinMax) {
    return bestWithinMax;
  }

  throw new Error('Animated thumbnail could not be encoded within the maximum size limit');
};

const handleStart = async (jobId: string, file: Blob): Promise<void> => {
  const startedAt = now();
  try {
    cancelledJobs.delete(jobId);
    postUpdate(
      jobId,
      createPrepResult('detecting', {
        startedAt,
        attempted: true,
        progress: 0.05,
        reason: 'Inspecting animated upload bytes',
      })
    );

    const bytes = new Uint8Array(await file.arrayBuffer());
    const inspection = inspectAnimatedImageBytes(bytes);
    throwIfCancelled(jobId);

    if (!inspection.animated || !inspection.mimeType) {
      postComplete(
        jobId,
        createPrepResult('failed', {
          startedAt,
          attempted: true,
          progress: 1,
          reason: 'Selected file is not a supported animated image',
        }),
        inspection
      );
      return;
    }

    if (!shouldAttemptAnimatedThumbnailPreparation(inspection)) {
      postComplete(
        jobId,
        createPrepResult('failed', {
          startedAt,
          attempted: false,
          progress: 1,
          reason: 'Animated thumbnail generation is not needed for this upload',
        }),
        inspection
      );
      return;
    }

    const decoded = await decodeAnimation(jobId, bytes, inspection.mimeType, inspection.format);
    throwIfCancelled(jobId);

    postUpdate(
      jobId,
      createPrepResult('generating', {
        startedAt,
        attempted: true,
        decoder: decoded.decoder,
        progress: 0.2,
        reason: `Decoded ${decoded.frames.length} frames with ${decoded.decoder}`,
      }),
      inspection
    );

    const encoded = await encodeBestEffortAnimatedThumbnail(jobId, decoded, startedAt);
    throwIfCancelled(jobId);

    const blob = new Blob([encoded.bytes], { type: ANIMATED_THUMBNAIL_MIME_TYPE });
    const result = createPrepResult('success', {
      startedAt,
      attempted: true,
      decoder: decoded.decoder,
      progress: 1,
      blob,
      mimeType: 'image/webp',
      width: encoded.width,
      height: encoded.height,
      size: encoded.size,
      reason: `Encoded animated thumbnail at q${encoded.quality}, ${encoded.fps}fps, ${encoded.width}x${encoded.height}`,
    });

    console.info('[animated-thumbnail]', {
      outcome: 'animated-thumbnail',
      decoder: decoded.decoder,
      durationMs: now() - startedAt,
      outputSize: encoded.size,
    });

    postComplete(jobId, result, inspection);
  } catch (error) {
    const cancelled =
      error instanceof Error && (error.message === CANCELLED_ERROR || cancelledJobs.has(jobId));
    const result = cancelled
      ? createPrepResult('cancelled', {
          startedAt,
          attempted: true,
          progress: 1,
          reason: 'Animated thumbnail generation was cancelled',
        })
      : createPrepResult('failed', {
          startedAt,
          attempted: true,
          progress: 1,
          reason: error instanceof Error ? error.message : 'Animated thumbnail generation failed',
        });

    if (!cancelled) {
      console.warn('[animated-thumbnail]', {
        outcome: 'failed',
        durationMs: now() - startedAt,
        error,
      });
    }

    postComplete(jobId, result);
  } finally {
    cancelledJobs.delete(jobId);
  }
};

worker.onmessage = (event: MessageEvent<AnimatedThumbnailWorkerRequest>) => {
  const payload = event.data;
  if (payload.type === 'cancel') {
    cancelledJobs.add(payload.jobId);
    return;
  }

  handleStart(payload.jobId, payload.file).catch(() => undefined);
};
