/* eslint-disable no-bitwise */

// Still-image compression on the main thread via canvas. JPEG for lossy /
// lossless buckets, downscale-to-PNG (plus optional quantize / WebP opt-ins)
// for transparent. Animated images are handled off-thread by the worker (see
// useImageCompression). EXIF orientation is baked implicitly: drawing through a
// canvas drops all metadata, and createImageBitmap applies orientation first.

import { decodeHeicToImageBitmap } from '../codecs/heicCodec';
import {
  JPEG_DOWNSCALE_LONG_EDGE,
  QUALITY_PRESETS,
  TRANSPARENT_QUANTIZE_DEFAULT_COLORS,
  TRANSPARENT_TARGET_LONG_EDGE,
} from './constants';
import {
  PNG_PAYLOAD_KEYWORDS,
  extractPngChunksByKeyword,
  splicePngChunksBeforeIend,
} from './pngChunks';
import {
  CompressionAction,
  CompressionOptions,
  CompressionResult,
  ImageClassification,
} from './types';

const STILL_WEBP_QUALITY: Record<CompressionOptions['preset'], number> = {
  smaller: 0.75,
  balanced: 0.85,
  higher: 0.92,
};

const loadBitmap = async (file: Blob): Promise<ImageBitmap> => {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return createImageBitmap(file);
  }
};

const fitWithin = (
  width: number,
  height: number,
  longEdgeCap: number
): { width: number; height: number; scaled: boolean } => {
  const longEdge = Math.max(width, height);
  if (longEdge <= longEdgeCap) return { width, height, scaled: false };
  const scale = longEdgeCap / longEdge;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scaled: true,
  };
};

const drawToCanvas = (
  bitmap: ImageBitmap,
  width: number,
  height: number,
  background?: string
): HTMLCanvasElement => {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Failed to acquire 2D canvas context');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(bitmap, 0, 0, width, height);
  return canvas;
};

const canvasToBlob = (canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> =>
  new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error(`canvas.toBlob failed for ${type}`))),
      type,
      quality
    );
  });

const extForMime = (mime: string): string => {
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/webp') return 'webp';
  return 'png';
};

const renameForType = (name: string, mime: string): string => {
  const base = name.replace(/\.[^./\\]+$/, '') || 'image';
  return `${base}.${extForMime(mime)}`;
};

const toFile = (blob: Blob, sourceName: string, mime: string): File =>
  new File([blob], renameForType(sourceName, mime), { type: mime });

export const compressStillImage = async (
  file: File,
  classification: ImageClassification,
  options: CompressionOptions
): Promise<CompressionResult> => {
  const { category } = classification;
  if (category === null || category === 'animated') {
    throw new Error('compressStillImage called for a non-still category');
  }

  // HEIC/HEIF can't be decoded by createImageBitmap in Chromium/WebKitGTK, so
  // route it through the libheif worker; every downstream step (downscale, JPEG
  // encode, canvas metadata drop) is identical to any other lossy image.
  const bitmap =
    classification.format === 'heic' ? await decodeHeicToImageBitmap(file) : await loadBitmap(file);
  const { width: sourceWidth, height: sourceHeight } = bitmap;
  const { preset } = options;

  try {
    if (category === 'transparent') {
      // Payload PNGs (character cards / generation metadata) must stay PNG so we
      // can copy their text chunks onto the result; WebP would drop them.
      const preserve = classification.preserveMetadata === true;
      const requestedMode = options.transparentMode ?? 'png';
      const mode = preserve && requestedMode === 'webp' ? 'png' : requestedMode;
      const fit = fitWithin(
        sourceWidth,
        sourceHeight,
        options.maxLongEdge ?? TRANSPARENT_TARGET_LONG_EDGE
      );
      const canvas = drawToCanvas(bitmap, fit.width, fit.height);
      const action: CompressionAction = {
        category,
        formatFrom: classification.format,
        formatTo: mode === 'webp' ? 'webp' : 'png',
        resizedFrom: fit.scaled ? { width: sourceWidth, height: sourceHeight } : undefined,
        resizedTo: fit.scaled ? { width: fit.width, height: fit.height } : undefined,
      };

      let blob: Blob;
      if (mode === 'quantize') {
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Failed to acquire 2D canvas context');
        const colors = options.quantizeColors ?? TRANSPARENT_QUANTIZE_DEFAULT_COLORS;
        const imageData = ctx.getImageData(0, 0, fit.width, fit.height);
        const upngModule = await import('upng-js');
        const UPNG = ('default' in upngModule ? upngModule.default : upngModule) as typeof upngModule;
        const png = UPNG.encode([imageData.data.buffer], fit.width, fit.height, colors);
        blob = new Blob([png], { type: 'image/png' });
        action.formatTo = 'png';
        action.quantizedColors = colors;
      } else if (mode === 'webp') {
        const quality = STILL_WEBP_QUALITY[preset];
        blob = await canvasToBlob(canvas, 'image/webp', quality);
        action.webpQuality = Math.round(quality * 100);
      } else {
        blob = await canvasToBlob(canvas, 'image/png');
      }

      // Re-encoding via canvas drops all ancillary chunks; copy the payload text
      // chunks from the source PNG back onto the (always-PNG) result verbatim.
      if (preserve && blob.type === 'image/png') {
        const srcBytes = new Uint8Array(await file.arrayBuffer());
        const chunks = extractPngChunksByKeyword(srcBytes, PNG_PAYLOAD_KEYWORDS);
        if (chunks.length) {
          const outBytes = new Uint8Array(await blob.arrayBuffer());
          const spliced = splicePngChunksBeforeIend(outBytes, chunks);
          blob = new Blob([spliced as unknown as BlobPart], { type: 'image/png' });
          action.preservedMetadata = classification.payloadKeywords ?? [];
        }
      }

      return {
        blob: toFile(blob, file.name, blob.type),
        width: fit.width,
        height: fit.height,
        originalSize: file.size,
        action,
      };
    }

    // lossy / lossless → JPEG
    const fit = fitWithin(
      sourceWidth,
      sourceHeight,
      options.maxLongEdge ?? JPEG_DOWNSCALE_LONG_EDGE
    );
    const canvas = drawToCanvas(bitmap, fit.width, fit.height, '#ffffff');
    const qualityPct =
      category === 'lossy'
        ? QUALITY_PRESETS[preset].lossyJpeg
        : QUALITY_PRESETS[preset].losslessJpeg;
    const blob = await canvasToBlob(canvas, 'image/jpeg', qualityPct / 100);
    const action: CompressionAction = {
      category,
      formatFrom: classification.format,
      formatTo: 'jpeg',
      jpegQuality: qualityPct,
      orientationBaked: classification.format === 'jpeg',
      resizedFrom: fit.scaled ? { width: sourceWidth, height: sourceHeight } : undefined,
      resizedTo: fit.scaled ? { width: fit.width, height: fit.height } : undefined,
    };
    return {
      blob: toFile(blob, file.name, 'image/jpeg'),
      width: fit.width,
      height: fit.height,
      originalSize: file.size,
      action,
    };
  } finally {
    bitmap.close?.();
  }
};
