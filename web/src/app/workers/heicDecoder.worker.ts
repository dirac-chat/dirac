/* eslint-disable no-restricted-globals */

// HEIC/HEIF decode worker. libheif compiles its wasm *synchronously*
// (`new WebAssembly.Module`), which is disallowed on the main thread for
// modules larger than 4 KB — so all decoding happens here, in a worker, where
// synchronous compilation is permitted regardless of size. The main thread only
// ever handles the resulting RGBA pixels (cheap `createImageBitmap` / canvas).
//
// The wasm binary is inlined into the bundle (base64), so there is no separate
// `.wasm` asset to serve — important for the Tauri webview and the PWA build.

import type {
  HeicDecodeRequest,
  HeicDecodeResponse,
} from './heicDecoder.types';
import { reportWorkerAssetLoadFailure } from '../state/webUpdateChannel';
import { downscaleRgba } from '../utils/media/codecs/downscaleRgba';

// libheif-js ships no usable types for its high-level HeifDecoder API (the
// bundled .d.ts only covers the low-level embind module), so type the slice we
// use by hand.
type HeifImage = {
  get_width(): number;
  get_height(): number;
  display(
    imageData: { data: Uint8ClampedArray; width: number; height: number },
    cb: (result: { data: Uint8ClampedArray; width: number; height: number } | null) => void
  ): void;
  free?(): void;
};
type HeifDecoder = { decode(data: Uint8Array): HeifImage[] };
type LibheifModule = { HeifDecoder: new () => HeifDecoder };
type LibheifFactory = (options?: Record<string, unknown>) => LibheifModule | Promise<LibheifModule>;

let modulePromise: Promise<LibheifModule> | undefined;

const loadModule = async (): Promise<LibheifModule> => {
  if (!modulePromise) {
    modulePromise = (async () => {
      // Deep .mjs import: the pre-bundled wasm variant with the binary inlined.
      // @ts-expect-error - libheif-js ships no type declarations for this entry
      const mod = await import('libheif-js/libheif-wasm/libheif-bundle.mjs');
      const factory = (mod.default ?? mod) as LibheifFactory;
      return factory();
    })().catch((error: unknown) => {
      reportWorkerAssetLoadFailure();
      throw error;
    });
  }
  return modulePromise;
};

const decode = async (bytes: Uint8Array): Promise<{ width: number; height: number; rgba: Uint8ClampedArray }> => {
  const libheif = await loadModule();
  const decoder = new libheif.HeifDecoder();
  const images = decoder.decode(bytes);
  if (!images || images.length === 0) {
    throw new Error('No image found in HEIC container');
  }
  // images[0] is the primary/main image of the container.
  const [image, ...rest] = images;
  try {
    const width = image.get_width();
    const height = image.get_height();
    if (!width || !height) throw new Error('HEIC image has zero dimensions');
    const imageData = {
      data: new Uint8ClampedArray(width * height * 4),
      width,
      height,
    };
    await new Promise<void>((resolve, reject) => {
      image.display(imageData, (result) => {
        if (!result) reject(new Error('HEIC decode failed'));
        else resolve();
      });
    });
    return { width, height, rgba: imageData.data };
  } finally {
    image.free?.();
    rest.forEach((img) => img.free?.());
  }
};

const worker = self as DedicatedWorkerGlobalScope;

worker.onmessage = async (event: MessageEvent<HeicDecodeRequest>) => {
  const { id, bytes, maxSize } = event.data;
  try {
    const full = await decode(new Uint8Array(bytes));
    const small =
      maxSize && maxSize > 0
        ? downscaleRgba(
            { width: full.width, height: full.height, data: full.rgba as Uint8ClampedArray<ArrayBuffer> },
            maxSize
          )
        : { width: full.width, height: full.height, data: full.rgba };
    const { width, height } = small;
    const rgba = small.data;
    const response: HeicDecodeResponse = {
      id,
      ok: true,
      width,
      height,
      // The buffer was freshly allocated here, so it is a real ArrayBuffer.
      rgba: rgba.buffer as ArrayBuffer,
    };
    // Transfer the pixel buffer to avoid a copy.
    worker.postMessage(response, [rgba.buffer]);
  } catch (error) {
    const response: HeicDecodeResponse = {
      id,
      ok: false,
      error: error instanceof Error ? error.message : 'HEIC decode failed',
    };
    worker.postMessage(response);
  }
};
