/* eslint-disable no-restricted-globals, no-await-in-loop, no-console, no-param-reassign, no-continue, no-restricted-syntax, prefer-destructuring, @typescript-eslint/no-explicit-any */

import { ParsedFrame, decompressFrames, parseGIF } from 'gifuct-js';
import * as UPNG from 'upng-js';
import { gifRepeatsToWebpPlays, preservedFrameDuration } from '../utils/media/packMediaPolicy';

import {
  inspectAnimatedImageBytes,
  shouldAttemptAnimatedThumbnailPreparation,
} from '../utils/media/animatedImage';
import { animatedWebpCodec, AnimatedWebpFrame } from '../utils/media/codecs/animatedWebpCodec';
import { getAnimatedWebpLoopCount } from '../utils/media/codecs/webpContainer';
import { preserveWebpTiming } from '../utils/media/codecs/preserveWebpTiming';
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
import { extractGifLoopCount } from '../utils/media/gifLoopCount';
import {
  AnimatedThumbnailWorkerRequest,
  AnimatedThumbnailWorkerResponse,
} from './animatedThumbnail.types';

type PreparedAnimation = {
  frames: AnimatedWebpFrame[];
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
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

const createFrameScaler = (targetWidth: number, targetHeight: number) => {
  const sourceCanvas = new OffscreenCanvas(1, 1);
  const sourceContext = getOffscreenContext(sourceCanvas);
  const targetCanvas = new OffscreenCanvas(targetWidth, targetHeight);
  const targetContext = getOffscreenContext(targetCanvas);
  targetContext.imageSmoothingEnabled = true;
  targetContext.imageSmoothingQuality = 'high';

  const scaleRgba = (rgba: Uint8Array, width: number, height: number): Uint8Array => {
    if (width === targetWidth && height === targetHeight) {
      return new Uint8Array(rgba);
    }

    sourceCanvas.width = width;
    sourceCanvas.height = height;
    sourceContext.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);

    targetCanvas.width = targetWidth;
    targetCanvas.height = targetHeight;
    targetContext.imageSmoothingEnabled = true;
    targetContext.imageSmoothingQuality = 'high';
    targetContext.clearRect(0, 0, targetWidth, targetHeight);
    targetContext.drawImage(sourceCanvas, 0, 0, targetWidth, targetHeight);
    return new Uint8Array(targetContext.getImageData(0, 0, targetWidth, targetHeight).data);
  };

  const scaleDrawable = (drawable: CanvasImageSource): Uint8Array => {
    targetCanvas.width = targetWidth;
    targetCanvas.height = targetHeight;
    targetContext.imageSmoothingEnabled = true;
    targetContext.imageSmoothingQuality = 'high';
    targetContext.clearRect(0, 0, targetWidth, targetHeight);
    targetContext.drawImage(drawable, 0, 0, targetWidth, targetHeight);
    return new Uint8Array(targetContext.getImageData(0, 0, targetWidth, targetHeight).data);
  };

  return {
    scaleRgba,
    scaleDrawable,
  };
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

const decodeWithGifuct = (
  data: Uint8Array,
  targetWidth: number,
  targetHeight: number,
  preserveAnimation = false
): PreparedAnimation => {
  const parsed = parseGIF(
    data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
  );
  const width = parsed.lsd.width;
  const height = parsed.lsd.height;
  const gifFrames = decompressFrames(parsed, true);
  // gifuct substitutes 100 ms for zero/missing delays. Those ambiguous files
  // stay original rather than silently acquiring new timing on upload.
  if (preserveAnimation && parsed.frames.some((frame: any) => frame.image && !frame.gce?.delay))
    throw new Error('GIF frame timing cannot be preserved');
  const repeats = extractGifLoopCount(parsed.frames as any);
  const loopCount = preserveAnimation ? gifRepeatsToWebpPlays(repeats) : repeats;
  const scaler = createFrameScaler(targetWidth, targetHeight);

  let pixels: Uint8ClampedArray = new Uint8ClampedArray(width * height * 4);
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
      rgba: scaler.scaleRgba(new Uint8Array(pixels), width, height),
      width: targetWidth,
      height: targetHeight,
      durationMs: (preserveAnimation ? preservedFrameDuration : normalizeDuration)(frame.delay),
    });

    previousFrame = frame;
  });

  return {
    frames,
    width: targetWidth,
    height: targetHeight,
    sourceWidth: width,
    sourceHeight: height,
    loopCount,
    decoder: 'gifuct-js',
  };
};

const decodeWithUpng = (
  data: Uint8Array,
  targetWidth: number,
  targetHeight: number,
  preserveAnimation = false
): PreparedAnimation => {
  const decoded = UPNG.decode(
    data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
  );
  if (preserveAnimation && (decoded.tabs.acTL?.num_plays ?? 0) > 65535)
    throw new Error('Loop count cannot be preserved');
  const scaler = createFrameScaler(targetWidth, targetHeight);
  const decodedFrames = UPNG.toRGBA8(decoded);
  const frames = decodedFrames.map((frame, index) => {
    const scaled = scaler.scaleRgba(new Uint8Array(frame), decoded.width, decoded.height);
    decodedFrames[index] = new ArrayBuffer(0);
    return {
      rgba: scaled,
      width: targetWidth,
      height: targetHeight,
      durationMs: (preserveAnimation ? preservedFrameDuration : normalizeDuration)(
        decoded.frames[index]?.delay
      ),
    };
  });

  return {
    frames,
    width: targetWidth,
    height: targetHeight,
    sourceWidth: decoded.width,
    sourceHeight: decoded.height,
    loopCount: decoded.tabs.acTL?.num_plays,
    decoder: 'upng-js',
  };
};

const decodeWithAnimatedWebp = async (
  data: Uint8Array,
  targetWidth: number,
  targetHeight: number,
  preserveAnimation = false
): Promise<PreparedAnimation> => {
  const decodedFrames = await animatedWebpCodec.decodeAnimation?.(data);
  if (!decodedFrames || decodedFrames.length === 0) {
    throw new Error('Animated WebP decoder returned no frames');
  }
  const scaler = createFrameScaler(targetWidth, targetHeight);
  const loopCount = getAnimatedWebpLoopCount(data);
  const frames = decodedFrames.map((frame) => ({
    rgba: scaler.scaleRgba(frame.rgba, frame.width, frame.height),
    width: targetWidth,
    height: targetHeight,
    durationMs: (preserveAnimation ? preservedFrameDuration : normalizeDuration)(frame.durationMs),
  }));

  return {
    frames,
    width: targetWidth,
    height: targetHeight,
    sourceWidth: decodedFrames[0].width,
    sourceHeight: decodedFrames[0].height,
    loopCount,
    decoder: 'wasm-webp',
  };
};

const decodeWithImageDecoder = async (
  data: Uint8Array,
  mimeType: string,
  targetWidth: number,
  targetHeight: number
): Promise<PreparedAnimation | undefined> => {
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
    const scaler = createFrameScaler(targetWidth, targetHeight);
    const frames: AnimatedWebpFrame[] = [];
    let sourceWidth = track?.displayWidth;
    let sourceHeight = track?.displayHeight;

    for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
      const decoded = await decoder.decode({ frameIndex, completeFramesOnly: true });
      const image = decoded.image;
      const width = image.displayWidth ?? image.codedWidth ?? track?.displayWidth ?? 1;
      const height = image.displayHeight ?? image.codedHeight ?? track?.displayHeight ?? 1;
      sourceWidth ??= width;
      sourceHeight ??= height;
      canvas.width = width;
      canvas.height = height;
      context.clearRect(0, 0, width, height);
      context.drawImage(image, 0, 0);
      frames.push({
        rgba: scaler.scaleDrawable(canvas),
        width: targetWidth,
        height: targetHeight,
        durationMs: normalizeDuration(
          typeof image.duration === 'number' ? Math.round(image.duration / 1000) : undefined
        ),
      });
      image.close?.();
    }

    decoder.close?.();

    return {
      frames,
      width: targetWidth,
      height: targetHeight,
      sourceWidth: sourceWidth ?? targetWidth,
      sourceHeight: sourceHeight ?? targetHeight,
      loopCount: typeof track?.repetitionCount === 'number' ? track.repetitionCount : undefined,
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
  format: ReturnType<typeof inspectAnimatedImageBytes>['format'],
  targetWidth: number,
  targetHeight: number,
  preserveAnimation = false
): Promise<PreparedAnimation> => {
  throwIfCancelled(jobId);

  const nativeDecoded = preserveAnimation
    ? undefined
    : await decodeWithImageDecoder(data, mimeType, targetWidth, targetHeight);
  if (nativeDecoded) return nativeDecoded;

  if (format === 'gif') {
    return decodeWithGifuct(data, targetWidth, targetHeight, preserveAnimation);
  }
  if (format === 'apng') {
    return decodeWithUpng(data, targetWidth, targetHeight, preserveAnimation);
  }
  if (format === 'webp') {
    return decodeWithAnimatedWebp(data, targetWidth, targetHeight, preserveAnimation);
  }

  throw new Error(`Unsupported animated image format: ${format}`);
};

const resampleFramesForFps = (frames: AnimatedWebpFrame[], fps: number): AnimatedWebpFrame[] => {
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
  prepared: PreparedAnimation,
  startedAt: number
): Promise<EncodedAttempt> => {
  const totalAttempts = DIMENSION_SCALES.length * FPS_STEPS.length * QUALITY_STEPS.length;
  let attemptIndex = 0;
  let bestWithinMax: EncodedAttempt | undefined;
  const baseWidth = prepared.width;
  const baseHeight = prepared.height;
  const framesByFps = new Map<number, AnimatedWebpFrame[]>();

  for (const scale of DIMENSION_SCALES) {
    const width = Math.max(1, Math.round(baseWidth * scale));
    const height = Math.max(1, Math.round(baseHeight * scale));

    for (const fps of FPS_STEPS) {
      let resampledFrames = framesByFps.get(fps);
      if (!resampledFrames) {
        resampledFrames = resampleFramesForFps(prepared.frames, fps);
        framesByFps.set(fps, resampledFrames);
      }
      const scaledFrames =
        width === baseWidth && height === baseHeight
          ? resampledFrames
          : scaleFrames(resampledFrames, width, height);
      let bestWithinHard: EncodedAttempt | undefined;

      for (const quality of QUALITY_STEPS) {
        throwIfCancelled(jobId);
        attemptIndex += 1;
        postUpdate(
          jobId,
          createPrepResult('generating', {
            startedAt,
            attempted: true,
            decoder: prepared.decoder,
            progress: 0.25 + (attemptIndex / totalAttempts) * 0.7,
            reason: `Encoding animated WebP at q${quality}, ${fps}fps, ${width}x${height}`,
          })
        );

        const bytes = await animatedWebpCodec.encodeAnimation(scaledFrames, width, height, {
          quality,
          loopCount: prepared.loopCount,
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

    const targetWidth = inspection.width ?? 1;
    const targetHeight = inspection.height ?? 1;
    const [baseWidth, baseHeight] = getAnimatedThumbnailDimensions(targetWidth, targetHeight);
    const decoded = await decodeAnimation(
      jobId,
      bytes,
      inspection.mimeType,
      inspection.format,
      baseWidth,
      baseHeight
    );
    throwIfCancelled(jobId);

    postUpdate(
      jobId,
      createPrepResult('generating', {
        startedAt,
        attempted: true,
        decoder: decoded.decoder,
        progress: 0.2,
        reason: `Prepared ${decoded.frames.length} thumbnail-sized frames with ${decoded.decoder}`,
      }),
      inspection
    );

    const encoded = await encodeBestEffortAnimatedThumbnail(jobId, decoded, startedAt);
    throwIfCancelled(jobId);

    const blob = new Blob([encoded.bytes as BlobPart], { type: ANIMATED_THUMBNAIL_MIME_TYPE });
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
      loopCount: decoded.loopCount,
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

const handleCompress = async (
  jobId: string,
  file: Blob,
  options: { maxLongEdge: number; quality: number; preserveAnimation?: boolean }
): Promise<void> => {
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

    // Full frame rate always; only cap the longest side so the raw frames fit
    // the encoder's 2 GiB wasm heap. Per-job worker termination reclaims it.
    const sourceWidth = inspection.width ?? 1;
    const sourceHeight = inspection.height ?? 1;
    const longEdge = Math.max(sourceWidth, sourceHeight);
    const scale = longEdge > options.maxLongEdge ? options.maxLongEdge / longEdge : 1;
    const targetWidth = Math.max(1, Math.round(sourceWidth * scale));
    const targetHeight = Math.max(1, Math.round(sourceHeight * scale));

    const decoded = await decodeAnimation(
      jobId,
      bytes,
      inspection.mimeType,
      inspection.format,
      targetWidth,
      targetHeight,
      options.preserveAnimation
    );
    throwIfCancelled(jobId);

    postUpdate(
      jobId,
      createPrepResult('generating', {
        startedAt,
        attempted: true,
        decoder: decoded.decoder,
        progress: 0.4,
        reason: `Encoding animated WebP at q${options.quality}, ${decoded.width}x${decoded.height}`,
      }),
      inspection
    );

    let encodedBytes = await animatedWebpCodec.encodeAnimation(
      decoded.frames,
      decoded.width,
      decoded.height,
      { quality: options.quality, loopCount: decoded.loopCount }
    );
    if (options.preserveAnimation)
      encodedBytes = preserveWebpTiming(
        encodedBytes,
        decoded.frames.map((frame) => frame.durationMs)
      );
    throwIfCancelled(jobId);

    const blob = new Blob([encodedBytes as BlobPart], { type: ANIMATED_THUMBNAIL_MIME_TYPE });
    postComplete(
      jobId,
      createPrepResult('success', {
        startedAt,
        attempted: true,
        decoder: decoded.decoder,
        progress: 1,
        blob,
        mimeType: 'image/webp',
        width: decoded.width,
        height: decoded.height,
        size: encodedBytes.byteLength,
        loopCount: decoded.loopCount,
        reason: `Compressed animated WebP at q${options.quality}, ${decoded.width}x${decoded.height}`,
      }),
      inspection
    );
  } catch (error) {
    const cancelled =
      error instanceof Error && (error.message === CANCELLED_ERROR || cancelledJobs.has(jobId));
    let reason = 'Animated compression failed';
    if (cancelled) {
      reason = 'Animated compression was cancelled';
    } else if (error instanceof Error) {
      reason = error.message;
    }
    postComplete(
      jobId,
      createPrepResult(cancelled ? 'cancelled' : 'failed', {
        startedAt,
        attempted: true,
        progress: 1,
        reason,
      })
    );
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

  if (payload.mode === 'compress' && payload.compress) {
    handleCompress(payload.jobId, payload.file, payload.compress).catch(() => undefined);
    return;
  }

  handleStart(payload.jobId, payload.file).catch(() => undefined);
};
