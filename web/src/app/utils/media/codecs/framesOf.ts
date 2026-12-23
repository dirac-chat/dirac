import { ParsedFrame, decompressFrame, parseGIF } from 'gifuct-js';
import * as UPNG from 'upng-js';
import { inspectAnimatedImageBytes } from '../animatedImage';
import { extractGifLoopCount } from '../gifLoopCount';
import { displayedGifFrameDuration, gifRepeatsToWebpPlays } from '../packMediaPolicy';
import { animatedWebpCodec } from './animatedWebpCodec';
import { getAnimatedWebpLoopCount } from './webpContainer';

/** A frame as it is seen, for as long as nobody asks for the next one. */
export type SeenFrame = { picture: CanvasImageSource; ms: number };
export type Frames = {
  count: number;
  width: number;
  height: number;
  /** How often it plays; 0 is without an end. */
  loops: number;
  each: () => AsyncGenerator<SeenFrame>;
  close: () => void;
};

/** The most pixels in all frames where all of them have to be in memory at once. */
const AT_ONCE = 64_000_000;

const shownMs = (ms: number) => Math.max(1, Math.min(0xffffff, Math.round(ms)));

type Track = { frameCount: number; repetitionCount: number };
type Decoder = {
  tracks: { ready: Promise<void>; selectedTrack: Track | null };
  completed: Promise<void>;
  decode: (options: { frameIndex: number }) => Promise<{ image: VideoFrame }>;
  close: () => void;
};
type DecoderClass = {
  new (init: { data: BufferSource; type: string; preferAnimation: boolean }): Decoder;
  isTypeSupported: (type: string) => Promise<boolean>;
};

const surface = (width: number, height: number) => {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No canvas');
  return { canvas, context };
};

const pixels = (data: Uint8Array | Uint8ClampedArray, width: number, height: number) =>
  new ImageData(new Uint8ClampedArray(data), width, height);

/** Through the browser's own decoder, one frame at a time. */
const byBrowser = async (
  bytes: Uint8Array<ArrayBuffer>,
  type: string,
  size: { width: number; height: number }
): Promise<Frames | undefined> => {
  const { ImageDecoder } = globalThis as { ImageDecoder?: DecoderClass };
  if (!ImageDecoder || !(await ImageDecoder.isTypeSupported(type).catch(() => false))) {
    return undefined;
  }
  const decoder = new ImageDecoder({ data: bytes, type, preferAnimation: true });
  try {
    await decoder.tracks.ready;
    await decoder.completed;
    const track = decoder.tracks.selectedTrack;
    if (!track || track.frameCount < 2) throw new Error('Nothing moves in it');
    const { frameCount: count, repetitionCount: repeats } = track;
    return {
      ...size,
      count,
      loops: Number.isFinite(repeats) ? repeats + 1 : 0,
      async *each() {
        for (let frameIndex = 0; frameIndex < count; frameIndex += 1) {
          // eslint-disable-next-line no-await-in-loop
          const { image } = await decoder.decode({ frameIndex });
          try {
            yield { picture: image, ms: shownMs((image.duration ?? 100_000) / 1000) };
          } finally {
            image.close();
          }
        }
      },
      close: () => decoder.close(),
    };
  } catch {
    decoder.close();
    return undefined;
  }
};

const ofGif = (bytes: Uint8Array<ArrayBuffer>): Frames => {
  const gif = parseGIF(bytes.slice().buffer);
  const { width, height } = gif.lsd;
  const pictures = gif.frames.filter((frame) => 'image' in frame);
  const { canvas, context } = surface(width, height);
  const patch = surface(1, 1);
  return {
    count: pictures.length,
    width,
    height,
    loops: gifRepeatsToWebpPlays(
      extractGifLoopCount(gif.frames as Parameters<typeof extractGifLoopCount>[0])
    ),
    async *each() {
      context.clearRect(0, 0, width, height);
      let last: ParsedFrame | undefined;
      let before: ImageData | undefined;
      for (let index = 0; index < pictures.length; index += 1) {
        if (last?.disposalType === 2) {
          const { left, top, width: wide, height: high } = last.dims;
          context.clearRect(left, top, wide, high);
        } else if (last?.disposalType === 3 && before) context.putImageData(before, 0, 0);
        const frame = decompressFrame(pictures[index], gif.gct, true);
        before = frame.disposalType === 3 ? context.getImageData(0, 0, width, height) : undefined;
        patch.canvas.width = frame.dims.width;
        patch.canvas.height = frame.dims.height;
        patch.context.putImageData(pixels(frame.patch, frame.dims.width, frame.dims.height), 0, 0);
        context.drawImage(patch.canvas, frame.dims.left, frame.dims.top);
        last = frame;
        yield { picture: canvas, ms: displayedGifFrameDuration(frame.delay) };
      }
    },
    close: () => undefined,
  };
};

/** Frames that a decoder gave all at once. */
const ofAll = (
  frames: { data: Uint8Array; ms: number }[],
  size: { width: number; height: number },
  loops: number
): Frames => {
  const { canvas, context } = surface(size.width, size.height);
  return {
    ...size,
    count: frames.length,
    loops,
    async *each() {
      for (let index = 0; index < frames.length; index += 1) {
        context.putImageData(pixels(frames[index].data, size.width, size.height), 0, 0);
        yield { picture: canvas, ms: shownMs(frames[index].ms || 100) };
      }
    },
    close: () => undefined,
  };
};

/** The frames of a moving GIF, WebP or PNG, each complete and in its turn. */
export const framesOf = async (bytes: Uint8Array<ArrayBuffer>): Promise<Frames> => {
  const { format, animated, width, height, frameCount = 0 } = inspectAnimatedImageBytes(bytes);
  if (!animated || !width || !height || format === 'avif' || format === 'unknown') {
    throw new Error('Nothing moves in it');
  }
  const type = { gif: 'image/gif', webp: 'image/webp', apng: 'image/png' }[format];
  const streamed = await byBrowser(bytes, type, { width, height });
  if (streamed) return streamed;
  if (format === 'gif') return ofGif(bytes);
  if (width * height * frameCount > AT_ONCE) throw new Error('Too large to be read at once');
  if (format === 'webp') {
    const frames = (await animatedWebpCodec.decodeAnimation?.(bytes)) ?? [];
    return ofAll(
      frames.map(({ rgba, durationMs }) => ({ data: rgba, ms: durationMs })),
      { width, height },
      getAnimatedWebpLoopCount(bytes) ?? 0
    );
  }
  const picture = UPNG.decode(bytes.slice().buffer);
  return ofAll(
    UPNG.toRGBA8(picture).map((data, index) => ({
      data: new Uint8Array(data),
      ms: picture.frames[index]?.delay ?? 100,
    })),
    { width, height },
    picture.tabs.acTL?.num_plays ?? 0
  );
};
