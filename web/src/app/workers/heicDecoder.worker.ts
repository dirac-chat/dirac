/* eslint-disable no-restricted-globals */

// HEIC/HEIF decode worker. libheif compiles its wasm *synchronously*
// (`new WebAssembly.Module`), which is disallowed on the main thread for
// modules larger than 4 KB — so all decoding happens here, in a worker, where
// synchronous compilation is permitted regardless of size. The main thread only
// ever handles the resulting RGBA pixels (cheap `createImageBitmap` / canvas).
//
// The wasm binary is inlined into the bundle (base64), so there is no separate
// `.wasm` asset to serve — important for the Tauri webview and the PWA build.

import type { HeicDecodeRequest, HeicDecodeResponse } from './heicDecoder.types';
import { reportWorkerAssetLoadFailure } from '../state/webUpdateChannel';
import { decodeHeif, type LibheifModule } from '../utils/media/codecs/decodeHeif';
import { downscaleRgba } from '../utils/media/codecs/downscaleRgba';
import { MediaTooLargeError } from '../utils/media/mediaTooLarge';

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

const worker = self as DedicatedWorkerGlobalScope;

worker.onmessage = async (event: MessageEvent<HeicDecodeRequest>) => {
  const { id, bytes, maxPixels, maxSize } = event.data;
  const answer = (response: HeicDecodeResponse, transfer: Transferable[] = []) =>
    worker.postMessage(response, transfer);
  try {
    const libheif = await loadModule();
    answer({ id, started: true });
    const full = await decodeHeif(libheif, new Uint8Array(bytes), maxPixels);
    const { width, height, data } =
      maxSize && maxSize > 0
        ? downscaleRgba({ width: full.width, height: full.height, data: full.rgba }, maxSize)
        : { width: full.width, height: full.height, data: full.rgba };
    // The buffer was freshly allocated here, so it is a real ArrayBuffer.
    const rgba = data.buffer as ArrayBuffer;
    // Transfer the pixel buffer to avoid a copy.
    answer({ id, ok: true, width, height, rgba }, [rgba]);
  } catch (error) {
    answer({
      id,
      ok: false,
      error: error instanceof Error ? error.message : 'HEIC decode failed',
      tooLarge: error instanceof MediaTooLargeError,
    });
  }
};
