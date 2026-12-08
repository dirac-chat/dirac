import webpWasmUrl from 'wasm-webp/dist/esm/webp-wasm.wasm?url';
import type {
  DecodedWebPAnimationFrame,
  Nullable,
  WebPAnimationFrame,
  WebPConfig,
} from 'wasm-webp/dist/types';
import { setAnimatedWebpLoopCount } from './webpContainer';
import { reportWorkerAssetLoadFailure } from '../../../state/webUpdateChannel';

export type AnimatedWebpFrame = {
  rgba: Uint8Array;
  width: number;
  height: number;
  durationMs: number;
};

export type AnimatedWebpEncodeOptions = {
  quality: number;
  loopCount?: number;
};

export type AnimatedWebpCodec = {
  encodeAnimation(
    frames: AnimatedWebpFrame[],
    width: number,
    height: number,
    options: AnimatedWebpEncodeOptions
  ): Promise<Uint8Array>;
  decodeAnimation?(data: Uint8Array): Promise<AnimatedWebpFrame[]>;
};

type WebpWasmModule = {
  VectorWebPAnimationFrame: new () => {
    push_back: (frame: {
      duration: number;
      data: Uint8Array;
      config: WebPConfig;
      has_config: boolean;
    }) => void;
  };
  encodeAnimation: (
    width: number,
    height: number,
    hasAlpha: boolean,
    frames: InstanceType<WebpWasmModule['VectorWebPAnimationFrame']>
  ) => Nullable<Uint8Array>;
  decodeAnimation: (
    data: Uint8Array,
    hasAlpha: boolean
  ) => Nullable<DecodedWebPAnimationFrame[]>;
};

const defaultWebpConfig: WebPConfig = {
  lossless: 0,
  quality: 100,
};

let modulePromise: Promise<WebpWasmModule> | undefined;

const loadModule = async (): Promise<WebpWasmModule> => {
  if (modulePromise) return modulePromise;

  modulePromise = (async () => {
    const [{ default: createModule }] = await Promise.all([
      // @ts-expect-error - wasm-webp ships no type declarations
      import('wasm-webp/dist/esm/webp-wasm.js'),
    ]);

    return createModule({
      locateFile: (path: string) => (path === 'webp-wasm.wasm' ? webpWasmUrl : path),
    }) as Promise<WebpWasmModule>;
  })().catch((error: unknown) => {
    reportWorkerAssetLoadFailure();
    throw error;
  });

  return modulePromise;
};

const toWebpFrameConfig = (quality: number): WebPConfig => ({
  ...defaultWebpConfig,
  quality: Math.min(100, Math.max(0, quality)),
});

const toWebpAnimationFrame = (
  frame: AnimatedWebpFrame,
  quality: number
): WebPAnimationFrame => ({
  data: frame.rgba,
  duration: frame.durationMs,
  config: toWebpFrameConfig(quality),
});

export const animatedWebpCodec: AnimatedWebpCodec = {
  encodeAnimation: async (frames, width, height, options) => {
    const module = await loadModule();
    const frameVector = new module.VectorWebPAnimationFrame();

    frames.forEach((frame) => {
      const webpFrame = toWebpAnimationFrame(frame, options.quality);
      frameVector.push_back({
        duration: webpFrame.duration,
        data: webpFrame.data,
        config: webpFrame.config ?? defaultWebpConfig,
        has_config: !!webpFrame.config,
      });
    });

    const encoded = module.encodeAnimation(width, height, true, frameVector);
    if (!encoded) {
      throw new Error('Animated WebP encoding returned no data');
    }
    if (typeof options.loopCount === 'number') {
      return setAnimatedWebpLoopCount(encoded, options.loopCount);
    }
    return encoded;
  },
  decodeAnimation: async (data) => {
    const module = await loadModule();
    const decoded = module.decodeAnimation(data, true);
    if (!decoded) {
      throw new Error('Animated WebP decoding returned no frames');
    }

    return decoded.map((frame) => ({
      rgba: frame.data,
      width: frame.width,
      height: frame.height,
      durationMs: frame.duration,
    }));
  },
};
