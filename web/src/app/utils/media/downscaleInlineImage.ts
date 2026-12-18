import { inspectAnimatedImageFile } from './animatedImage';
import { isAnimatedImageSource } from '../mimeTypes';
import { CanvasReadbackRoutes, canvasReadbackRoutes, decodeViaHtmlImage } from './canvasReadback';

export const INLINE_DOWNSCALE_MAX_EDGE = 2048;
export const INLINE_DOWNSCALE_MAX_PIXELS = 4_000_000;
export const INLINE_PREVIEW_MIN_EDGE = 1024;
export const INLINE_PREVIEW_MAX_AREA_RATIO = 0.5;
export const INLINE_PREVIEW_BOX_STEP = 16;
export const DEFAULT_INLINE_DISPLAY_MAX_EDGE = 400;

/** A timeline tile's size in device pixels, rounded up so small layout jitter keeps one size. */
export type InlinePreviewBox = { width: number; height: number };

export type InlineImageSourceKind = 'thumbnail' | 'full';

export type InlineDownscaleOptions = {
  sourceKind: InlineImageSourceKind;
  knownAnimated?: boolean;
  mimeType?: string;
  body?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  /** The tile to fill, in device pixels (see `resolveInlinePreviewBox`). */
  box?: InlinePreviewBox;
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

const roundUpToStep = (value: number): number =>
  Math.ceil(value / INLINE_PREVIEW_BOX_STEP) * INLINE_PREVIEW_BOX_STEP;

/**
 * The tile a reduced picture must fill, in device pixels: its CSS size (the
 * default edge for a side not measured) times the device pixel ratio.
 */
export const resolveInlinePreviewBox = (
  tileWidth?: number,
  tileHeight?: number,
  dpr?: number
): InlinePreviewBox => {
  const side = (value?: number) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0
      ? value
      : DEFAULT_INLINE_DISPLAY_MAX_EDGE;
  const resolvedDpr = resolveDevicePixelRatio(dpr);
  return {
    width: roundUpToStep(side(tileWidth) * resolvedDpr),
    height: roundUpToStep(side(tileHeight) * resolvedDpr),
  };
};

/**
 * The size to reduce a `naturalWidth` x `naturalHeight` picture to for a tile
 * of `box` device pixels, or undefined when it is better shown as it is.
 *
 * A tile shows its picture whole ("contain") or filling it ("cover", while
 * hovered or by the user's choice), so the reduced picture is at least as wide
 * and at least as high as the tile, never upscaled by "cover", and its long
 * edge keeps at least INLINE_PREVIEW_MIN_EDGE. When that leaves more than
 * INLINE_PREVIEW_MAX_AREA_RATIO of the original pixels, the saving is not
 * worth a second copy and the original is shown.
 */
export const computeInlinePreviewDimensions = (
  naturalWidth: number,
  naturalHeight: number,
  box: InlinePreviewBox
): { width: number; height: number } | undefined => {
  if (
    !Number.isFinite(naturalWidth) ||
    !Number.isFinite(naturalHeight) ||
    naturalWidth <= 0 ||
    naturalHeight <= 0 ||
    !Number.isFinite(box.width) ||
    !Number.isFinite(box.height) ||
    box.width <= 0 ||
    box.height <= 0
  ) {
    return undefined;
  }
  const scale = Math.max(
    box.width / naturalWidth,
    box.height / naturalHeight,
    INLINE_PREVIEW_MIN_EDGE / Math.max(naturalWidth, naturalHeight)
  );
  if (scale >= 1) return undefined;
  // Rounded up (past floating-point dust) so neither side ends below the tile.
  const scaled = (value: number) => Math.min(value, Math.max(1, Math.ceil(value * scale - 1e-6)));
  const width = scaled(naturalWidth);
  const height = scaled(naturalHeight);
  if (width * height > INLINE_PREVIEW_MAX_AREA_RATIO * naturalWidth * naturalHeight) {
    return undefined;
  }
  return { width, height };
};

/** A reduced picture's size, and what it was made for. */
export type InlinePreviewShape = {
  width: number;
  height: number;
  /** The original's size, when known. */
  natural?: { width: number; height: number };
  /** The tile, in device pixels, it was made for. */
  madeFor: InlinePreviewBox;
};

/**
 * Whether a reduced picture is still sharp in a tile of `box` device pixels:
 * it covers the tile at the size the tile shows the original ("cover", the
 * larger of the two), or it was made for a tile at least as large on both
 * sides. A tile that shrank never needs another; one that grew (a wider
 * window, a denser screen, a size first unmeasured) needs one only once this
 * one would be stretched.
 */
export const inlinePreviewSufficient = (
  preview: InlinePreviewShape,
  box: InlinePreviewBox
): boolean => {
  if (box.width <= preview.madeFor.width && box.height <= preview.madeFor.height) return true;
  const { natural } = preview;
  if (
    !natural ||
    !Number.isFinite(natural.width) ||
    !Number.isFinite(natural.height) ||
    natural.width <= 0 ||
    natural.height <= 0
  ) {
    return false;
  }
  const scale = Math.min(1, Math.max(box.width / natural.width, box.height / natural.height));
  // The tile's box is rounded up already; a pixel short of it is not seen.
  const needed = (value: number) => Math.ceil(value * scale - 1e-6) - 1;
  return preview.width >= needed(natural.width) && preview.height >= needed(natural.height);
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
  quality: number | undefined,
  routes: CanvasReadbackRoutes
): Promise<Blob | undefined> => {
  if (routes.offscreen && typeof OffscreenCanvas === 'function') {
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

  if (
    !routes.element ||
    typeof document === 'undefined' ||
    typeof document.createElement !== 'function'
  ) {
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

    // A canvas that scrambles what it gives back (a browser resisting
    // fingerprinting) would turn the picture into noise: the original shows.
    const routes = await canvasReadbackRoutes();
    if (!routes.offscreen && !routes.element) return unchanged;

    const box = options.box ?? resolveInlinePreviewBox();
    const output = selectOutputFormat(effectiveMimeType);

    if (typeof createImageBitmap === 'function') {
      const requestedTarget = hasKnownDimensions
        ? computeInlinePreviewDimensions(
            options.naturalWidth as number,
            options.naturalHeight as number,
            box
          )
        : undefined;
      if (hasKnownDimensions && !requestedTarget) return unchanged;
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
            requestedTarget ?? computeInlinePreviewDimensions(bitmap.width, bitmap.height, box);
          if (!target) return unchanged;
          const encoded = await renderSourceToBlob(
            bitmap,
            target.width,
            target.height,
            output.type,
            output.quality,
            routes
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
      const target = computeInlinePreviewDimensions(sourceWidth, sourceHeight, box);
      if (!target) return unchanged;
      const encoded = await renderSourceToBlob(
        image,
        target.width,
        target.height,
        output.type,
        output.quality,
        routes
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
