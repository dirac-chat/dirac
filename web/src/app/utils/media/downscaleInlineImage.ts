import { inspectAnimatedImageFile } from './animatedImage';
import { isAnimatedImageSource } from '../mimeTypes';

export const INLINE_DOWNSCALE_MAX_EDGE = 2048;
export const INLINE_DOWNSCALE_MAX_PIXELS = 4_000_000;
export const INLINE_PREVIEW_MIN_EDGE = 1024;
export const INLINE_PREVIEW_MAX_EDGE = 1600;
export const DEFAULT_INLINE_DISPLAY_MAX_EDGE = 400;

const IMAGE_DECODE_TIMEOUT_MS = 10_000;

export type InlineImageSourceKind = 'thumbnail' | 'full';

export type InlineDownscaleOptions = {
  sourceKind: InlineImageSourceKind;
  knownAnimated?: boolean;
  mimeType?: string;
  body?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  displayMaxEdge?: number;
  dpr?: number;
  targetMaxEdge?: number;
};

export type InlineDownscaleResult = {
  blob: Blob;
  downscaled: boolean;
  width?: number;
  height?: number;
};

export const isOversizedInlineImage = (width?: number, height?: number): boolean => {
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return false;
  }
  return (
    width > INLINE_DOWNSCALE_MAX_EDGE ||
    height > INLINE_DOWNSCALE_MAX_EDGE ||
    width * height > INLINE_DOWNSCALE_MAX_PIXELS
  );
};

const resolveDevicePixelRatio = (dpr?: number): number => {
  if (typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0) return dpr;
  if (
    typeof window !== 'undefined' &&
    Number.isFinite(window.devicePixelRatio) &&
    window.devicePixelRatio > 0
  ) {
    return window.devicePixelRatio;
  }
  return 1;
};

export const computeInlinePreviewMaxEdge = (displayMaxEdge?: number, dpr?: number): number => {
  const safeDisplay =
    typeof displayMaxEdge === 'number' && Number.isFinite(displayMaxEdge) && displayMaxEdge > 0
      ? displayMaxEdge
      : DEFAULT_INLINE_DISPLAY_MAX_EDGE;
  const resolvedDpr = resolveDevicePixelRatio(dpr);
  return Math.round(
    Math.min(INLINE_PREVIEW_MAX_EDGE, Math.max(safeDisplay * resolvedDpr, INLINE_PREVIEW_MIN_EDGE))
  );
};

export const computeDownscaledDimensions = (
  width: number,
  height: number,
  maxEdge: number
): { width: number; height: number } => {
  const longEdge = Math.max(width, height);
  if (longEdge <= 0 || maxEdge <= 0 || longEdge <= maxEdge) {
    return {
      width: Math.max(1, Math.round(width)),
      height: Math.max(1, Math.round(height)),
    };
  }
  const scale = maxEdge / longEdge;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
};

const selectOutputFormat = (mimeType?: string): { type: string; quality?: number } => {
  const normalized = mimeType?.split(';')[0]?.trim().toLowerCase();
  if (normalized === 'image/jpeg' || normalized === 'image/jpg' || normalized === 'image/bmp') {
    return { type: 'image/jpeg', quality: 0.86 };
  }
  return { type: 'image/webp', quality: 0.88 };
};

const hasCanvasSupport = (): boolean =>
  typeof OffscreenCanvas === 'function' ||
  (typeof document !== 'undefined' && typeof document.createElement === 'function');

const renderSourceToBlob = async (
  source: CanvasImageSource,
  width: number,
  height: number,
  preferredType: string,
  quality?: number
): Promise<Blob | undefined> => {
  if (typeof OffscreenCanvas === 'function') {
    const offscreen = new OffscreenCanvas(width, height);
    try {
      const ctx = offscreen.getContext('2d');
      if (ctx && typeof offscreen.convertToBlob === 'function') {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(source, 0, 0, width, height);
        try {
          const encoded = await offscreen.convertToBlob({ type: preferredType, quality });
          if (encoded && encoded.size > 0) return encoded;
        } catch {
          if (preferredType !== 'image/png') {
            try {
              const fallback = await offscreen.convertToBlob({ type: 'image/png' });
              if (fallback && fallback.size > 0) return fallback;
            } catch {
              /* Fall through to HTMLCanvasElement fallback. */
            }
          }
        }
      }
    } finally {
      offscreen.width = 0;
      offscreen.height = 0;
    }
  }

  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return undefined;
  }

  const canvas = document.createElement('canvas');
  try {
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx || typeof canvas.toBlob !== 'function') return undefined;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, width, height);
    const encode = (type: string, q?: number): Promise<Blob | null> =>
      new Promise((resolve) => {
        canvas.toBlob((value) => resolve(value), type, q);
      });
    const encoded = await encode(preferredType, quality);
    if (encoded && encoded.size > 0) return encoded;
    if (preferredType !== 'image/png') {
      const fallback = await encode('image/png');
      if (fallback && fallback.size > 0) return fallback;
    }
    return undefined;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
};

const createResizedImageBitmap = async (
  blob: Blob,
  targetWidth?: number,
  targetHeight?: number
): Promise<ImageBitmap | undefined> => {
  if (typeof createImageBitmap !== 'function') return undefined;
  if (targetWidth && targetHeight) {
    try {
      return await createImageBitmap(blob, {
        resizeWidth: targetWidth,
        resizeHeight: targetHeight,
        resizeQuality: 'high',
        imageOrientation: 'from-image',
      });
    } catch {
      try {
        return await createImageBitmap(blob, {
          resizeWidth: targetWidth,
          resizeHeight: targetHeight,
        });
      } catch {
        /* Fall through to plain createImageBitmap below. */
      }
    }
  }
  try {
    return await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch {
    try {
      return await createImageBitmap(blob);
    } catch {
      return undefined;
    }
  }
};

const decodeViaHtmlImage = async (
  blob: Blob
): Promise<{ image: HTMLImageElement; cleanup: () => void } | undefined> => {
  if (
    typeof Image === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    typeof URL.revokeObjectURL !== 'function'
  ) {
    return undefined;
  }
  const image = new Image();
  const url = URL.createObjectURL(blob);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(timer);
    image.removeAttribute?.('src');
    URL.revokeObjectURL(url);
  };
  try {
    image.src = url;
    await Promise.race([
      image.decode(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Image decode timed out')),
          IMAGE_DECODE_TIMEOUT_MS
        );
      }),
    ]);
    clearTimeout(timer);
    return { image, cleanup };
  } catch {
    cleanup();
    return undefined;
  }
};

/**
 * Downscales an oversized non-animated full-resolution inline image into a
 * display-sized preview Blob so mounted timeline tiles do not retain huge
 * decoded pixel buffers. Leaves normal/smaller images, thumbnailed images,
 * and all animated images untouched, and falls back to the original Blob if
 * downscaling is unavailable or fails.
 */
export const downscaleInlineImage = async (
  blob: Blob,
  options: InlineDownscaleOptions
): Promise<InlineDownscaleResult> => {
  const unchanged: InlineDownscaleResult = { blob, downscaled: false };

  if (options.sourceKind !== 'full') return unchanged;

  const effectiveMimeType = options.mimeType ?? blob.type;
  if (options.knownAnimated || isAnimatedImageSource(options.body, effectiveMimeType)) {
    return unchanged;
  }

  const hasKnownDimensions =
    typeof options.naturalWidth === 'number' && typeof options.naturalHeight === 'number';
  if (hasKnownDimensions && !isOversizedInlineImage(options.naturalWidth, options.naturalHeight)) {
    return unchanged;
  }

  if (!hasCanvasSupport()) return unchanged;

  try {
    const inspection = await inspectAnimatedImageFile(blob);
    if (inspection.animated) return unchanged;
    if (
      !hasKnownDimensions &&
      typeof inspection.width === 'number' &&
      typeof inspection.height === 'number' &&
      !isOversizedInlineImage(inspection.width, inspection.height)
    ) {
      return unchanged;
    }

    const targetMaxEdge =
      options.targetMaxEdge ?? computeInlinePreviewMaxEdge(options.displayMaxEdge, options.dpr);
    const output = selectOutputFormat(effectiveMimeType);

    if (typeof createImageBitmap === 'function') {
      const requestedTarget = hasKnownDimensions
        ? computeDownscaledDimensions(
            options.naturalWidth as number,
            options.naturalHeight as number,
            targetMaxEdge
          )
        : undefined;
      const bitmap = await createResizedImageBitmap(
        blob,
        requestedTarget?.width,
        requestedTarget?.height
      );
      if (bitmap) {
        try {
          if (bitmap.width <= 0 || bitmap.height <= 0) return unchanged;
          if (!hasKnownDimensions && !isOversizedInlineImage(bitmap.width, bitmap.height)) {
            return unchanged;
          }
          const target =
            requestedTarget ??
            computeDownscaledDimensions(bitmap.width, bitmap.height, targetMaxEdge);
          const encoded = await renderSourceToBlob(
            bitmap,
            target.width,
            target.height,
            output.type,
            output.quality
          );
          if (encoded) {
            return {
              blob: encoded,
              downscaled: true,
              width: target.width,
              height: target.height,
            };
          }
          return unchanged;
        } finally {
          bitmap.close?.();
        }
      }
    }

    const decoded = await decodeViaHtmlImage(blob);
    if (!decoded) return unchanged;
    try {
      const { image } = decoded;
      const sourceWidth = hasKnownDimensions
        ? (options.naturalWidth as number)
        : image.naturalWidth;
      const sourceHeight = hasKnownDimensions
        ? (options.naturalHeight as number)
        : image.naturalHeight;
      if (!isOversizedInlineImage(sourceWidth, sourceHeight)) return unchanged;
      const target = computeDownscaledDimensions(sourceWidth, sourceHeight, targetMaxEdge);
      const encoded = await renderSourceToBlob(
        image,
        target.width,
        target.height,
        output.type,
        output.quality
      );
      if (encoded) {
        return {
          blob: encoded,
          downscaled: true,
          width: target.width,
          height: target.height,
        };
      }
      return unchanged;
    } finally {
      decoded.cleanup();
    }
  } catch {
    return unchanged;
  }
};
