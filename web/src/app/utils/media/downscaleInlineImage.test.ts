/* eslint-disable max-classes-per-file */
import assert from 'node:assert/strict';
import test, { TestContext } from 'node:test';
import {
  INLINE_DOWNSCALE_MAX_EDGE,
  INLINE_DOWNSCALE_MAX_PIXELS,
  INLINE_PREVIEW_MAX_AREA_RATIO,
  INLINE_PREVIEW_MIN_EDGE,
  computeInlinePreviewDimensions,
  downscaleInlineImage,
  inlinePreviewSufficient,
  isOversizedInlineImage,
  resolveInlinePreviewBox,
} from './downscaleInlineImage';
import { setCanvasReadbackRoutesForTests } from './canvasReadback';

// The readback check has tests of its own; here both canvas routes are
// faithful unless a test says otherwise. Set in each test, since the test
// runner may share this module with other files.
const faithfulCanvas = (t: TestContext): void => {
  setCanvasReadbackRoutesForTests({ offscreen: true, element: true });
  t.after(() => setCanvasReadbackRoutesForTests());
};

const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);

const u32be = (value: number): Uint8Array => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
};

const u32le = (value: number): Uint8Array => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
};

const concatBytes = (parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  parts.forEach((part) => {
    out.set(part, offset);
    offset += part.length;
  });
  return out;
};

const toBlobPart = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const pngChunk = (type: string, data: Uint8Array): Uint8Array =>
  concatBytes([u32be(data.length), ascii(type), data, u32be(0)]);

const makeStaticPngBlob = (width: number, height: number): Blob => {
  const ihdr = pngChunk('IHDR', new Uint8Array([...u32be(width), ...u32be(height), 8, 6, 0, 0, 0]));
  const idat = pngChunk('IDAT', new Uint8Array([1, 2, 3, 4]));
  const iend = pngChunk('IEND', new Uint8Array());
  return new Blob([toBlobPart(concatBytes([PNG_SIGNATURE, ihdr, idat, iend]))], {
    type: 'image/png',
  });
};

const makeApngBlob = (width: number, height: number): Blob => {
  const ihdr = pngChunk('IHDR', new Uint8Array([...u32be(width), ...u32be(height), 8, 6, 0, 0, 0]));
  const actl = pngChunk('acTL', new Uint8Array([...u32be(4), ...u32be(0)]));
  const idat = pngChunk('IDAT', new Uint8Array([1, 2, 3, 4]));
  const iend = pngChunk('IEND', new Uint8Array());
  return new Blob([toBlobPart(concatBytes([PNG_SIGNATURE, ihdr, actl, idat, iend]))], {
    type: 'image/png',
  });
};

const makeStaticJpegBlob = (): Blob =>
  new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])], {
    type: 'image/jpeg',
  });

const u16le = (value: number): Uint8Array => {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, true);
  return bytes;
};

const u24le = (value: number): Uint8Array => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes.subarray(0, 3);
};

const makeAnimatedGifBlob = (width: number, height: number): Blob => {
  const header = concatBytes([
    ascii('GIF89a'),
    u16le(width),
    u16le(height),
    new Uint8Array([
      0x00, 0x00, 0x00,
      // Frame 1 image descriptor + empty image data
      0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x00,
      // Frame 2 image descriptor + empty image data
      0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x00,
      // Trailer
      0x3b,
    ]),
  ]);
  return new Blob([toBlobPart(header)], { type: 'image/png' });
};

const makeAnimatedWebpBlob = (width: number, height: number): Blob => {
  const vp8xData = concatBytes([
    new Uint8Array([0x02, 0, 0, 0]),
    u24le(width - 1),
    u24le(height - 1),
  ]);
  const bytes = concatBytes([
    ascii('RIFF'),
    u32le(24),
    ascii('WEBP'),
    ascii('VP8X'),
    u32le(vp8xData.length),
    vp8xData,
  ]);
  return new Blob([toBlobPart(bytes)], { type: 'image/webp' });
};

const makeAnimatedAvifBlob = (): Blob => {
  const bytes = concatBytes([u32be(20), ascii('ftyp'), ascii('avif'), u32be(0), ascii('avis')]);
  return new Blob([toBlobPart(bytes)], { type: 'image/avif' });
};

const patchedKeysByTest = new WeakMap<TestContext, Set<string>>();

const patchGlobal = (t: TestContext, key: string, value: unknown): void => {
  let keys = patchedKeysByTest.get(t);
  if (!keys) {
    keys = new Set();
    patchedKeysByTest.set(t, keys);
  }
  if (!keys.has(key)) {
    keys.add(key);
    const hadOwn = Object.prototype.hasOwnProperty.call(globalThis, key);
    const original = (globalThis as Record<string, unknown>)[key];
    t.after(() => {
      if (hadOwn) {
        Object.defineProperty(globalThis, key, {
          value: original,
          configurable: true,
          writable: true,
        });
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    });
  }
  Object.defineProperty(globalThis, key, {
    value,
    configurable: true,
    writable: true,
  });
};

test('isOversizedInlineImage enforces 2048px edge and 4MP pixel thresholds', () => {
  assert.equal(INLINE_DOWNSCALE_MAX_EDGE, 2048);
  assert.equal(INLINE_DOWNSCALE_MAX_PIXELS, 4_000_000);

  assert.equal(isOversizedInlineImage(1920, 1080), false);
  assert.equal(isOversizedInlineImage(2000, 2000), false);
  assert.equal(isOversizedInlineImage(2048, 1953), false);
  assert.equal(isOversizedInlineImage(0, 0), false);
  assert.equal(isOversizedInlineImage(undefined, 3000), false);
  assert.equal(isOversizedInlineImage(Number.NaN, 3000), false);

  assert.equal(isOversizedInlineImage(2049, 100), true);
  assert.equal(isOversizedInlineImage(100, 2049), true);
  assert.equal(isOversizedInlineImage(2048, 2048), true);
  assert.equal(isOversizedInlineImage(4032, 3024), true);
});

test('resolveInlinePreviewBox scales the tile by the pixel ratio and rounds up', () => {
  assert.deepEqual(resolveInlinePreviewBox(300, 400, 2), { width: 608, height: 800 });
  assert.deepEqual(resolveInlinePreviewBox(300, 225, 1), { width: 304, height: 240 });
  // A side not measured counts as the default edge.
  assert.deepEqual(resolveInlinePreviewBox(undefined, undefined, 1), { width: 400, height: 400 });
  assert.deepEqual(resolveInlinePreviewBox(0, 225, 1.5), { width: 608, height: 352 });
});

test('computeInlinePreviewDimensions keeps a long edge of at least 1024 for wide photos', () => {
  assert.equal(INLINE_PREVIEW_MIN_EDGE, 1024);
  assert.deepEqual(computeInlinePreviewDimensions(4032, 3024, { width: 304, height: 240 }), {
    width: 1024,
    height: 768,
  });
  assert.deepEqual(computeInlinePreviewDimensions(3000, 4000, { width: 1200, height: 1600 }), {
    width: 1200,
    height: 1600,
  });
});

test('computeInlinePreviewDimensions fills the tile width for tall screenshots', () => {
  // A 1080x6000 screenshot in a 300x400 tile at 2x: "cover" shows it 600
  // device pixels wide, so the reduced picture is at least that wide.
  const box = resolveInlinePreviewBox(300, 400, 2);
  const target = computeInlinePreviewDimensions(1080, 6000, box);
  assert.ok(target);
  assert.ok(target.width >= 600, `width ${target.width}`);
  assert.ok(target.width >= box.width);
  assert.ok(target.height >= box.height);
  assert.equal(target.width, 608);
  assert.equal(target.height, 3378);

  // At 3x the reduction would keep most of the pixels: shown as it is.
  assert.equal(
    computeInlinePreviewDimensions(1080, 6000, resolveInlinePreviewBox(300, 400, 3)),
    undefined
  );
});

test('a reduced picture stays while its tile shrinks and is made again once it would stretch', () => {
  // A 1080x6000 screenshot reduced for a 300x400 tile at 1x.
  const madeFor = resolveInlinePreviewBox(300, 400, 1);
  const made = computeInlinePreviewDimensions(1080, 6000, madeFor);
  assert.ok(made);
  const preview = { ...made, natural: { width: 1080, height: 6000 }, madeFor };

  // The same tile, or a smaller one, never needs another.
  assert.equal(inlinePreviewSufficient(preview, madeFor), true);
  assert.equal(inlinePreviewSufficient(preview, resolveInlinePreviewBox(200, 300, 1)), true);
  // Larger, while the picture still covers it: no new one either. Its long
  // edge was kept at 1024 at least, more than this tile shows.
  assert.equal(inlinePreviewSufficient(preview, resolveInlinePreviewBox(300, 900, 1)), true);
  // A wider window, or a denser screen: it would be stretched.
  assert.equal(inlinePreviewSufficient(preview, resolveInlinePreviewBox(420, 400, 1)), false);
  assert.equal(inlinePreviewSufficient(preview, resolveInlinePreviewBox(300, 400, 2)), false);

  // A reduction made for the grown tile is enough there, to the pixel.
  const grownBox = resolveInlinePreviewBox(300, 400, 2);
  const grown = computeInlinePreviewDimensions(1080, 6000, grownBox);
  assert.ok(grown);
  assert.equal(
    inlinePreviewSufficient(
      { ...grown, natural: { width: 1080, height: 6000 }, madeFor: grownBox },
      grownBox
    ),
    true
  );
  // Made for another tile, it is judged by its size: covering is enough.
  assert.equal(
    inlinePreviewSufficient(
      { ...grown, natural: { width: 1080, height: 6000 }, madeFor },
      grownBox
    ),
    true
  );
});

test('a tile larger than the original needs only the original size', () => {
  const madeFor = { width: 400, height: 400 };
  const full = { width: 3000, height: 2000, natural: { width: 3000, height: 2000 }, madeFor };
  assert.equal(inlinePreviewSufficient(full, { width: 4000, height: 4000 }), true);
  const half = { width: 1500, height: 1000, natural: { width: 3000, height: 2000 }, madeFor };
  assert.equal(inlinePreviewSufficient(half, { width: 1504, height: 1008 }), false);
  assert.equal(inlinePreviewSufficient(half, { width: 1488, height: 400 }), true);
});

test('without the original size, only the tile it was made for counts', () => {
  const madeFor = { width: 608, height: 800 };
  const preview = { width: 608, height: 3378, madeFor };
  assert.equal(inlinePreviewSufficient(preview, { width: 608, height: 800 }), true);
  assert.equal(inlinePreviewSufficient(preview, { width: 400, height: 800 }), true);
  assert.equal(inlinePreviewSufficient(preview, { width: 624, height: 800 }), false);
  assert.equal(
    inlinePreviewSufficient(
      { ...preview, natural: { width: Number.NaN, height: 6000 } },
      { width: 624, height: 800 }
    ),
    false
  );
});

test('computeInlinePreviewDimensions never reduces below the tile and never enlarges', () => {
  assert.equal(computeInlinePreviewDimensions(800, 600, { width: 1600, height: 1600 }), undefined);
  assert.equal(computeInlinePreviewDimensions(0, 600, { width: 400, height: 400 }), undefined);
  assert.equal(computeInlinePreviewDimensions(4000, 3000, { width: 0, height: 400 }), undefined);

  const sizes = [
    [2049, 100],
    [100, 2049],
    [1080, 6000],
    [1170, 25000],
    [4032, 3024],
    [3024, 4032],
    [8000, 8000],
    [20000, 600],
    [2560, 1600],
  ];
  const boxes = [
    { width: 304, height: 240 },
    { width: 608, height: 800 },
    { width: 912, height: 1200 },
    { width: 400, height: 400 },
    { width: 1200, height: 48 },
  ];
  sizes.forEach(([w, h]) => {
    boxes.forEach((box) => {
      const target = computeInlinePreviewDimensions(w, h, box);
      if (!target) return;
      const label = `${w}x${h} in ${box.width}x${box.height}`;
      assert.ok(target.width >= box.width, `width ${label}`);
      assert.ok(target.height >= box.height, `height ${label}`);
      assert.ok(target.width <= w && target.height <= h, `not enlarged ${label}`);
      assert.ok(Math.max(target.width, target.height) >= INLINE_PREVIEW_MIN_EDGE, label);
      assert.ok(target.width * target.height <= INLINE_PREVIEW_MAX_AREA_RATIO * w * h, label);
      // Same aspect ratio, within the rounding of each side.
      assert.ok(Math.abs(target.width * h - target.height * w) <= w + h, `aspect ${label}`);
    });
  });
});

test('threshold gating skips normal images, thumbnailed images, and animated images untouched', async (t) => {
  faithfulCanvas(t);
  let bitmapCalls = 0;
  let canvasConstructed = 0;
  patchGlobal(t, 'createImageBitmap', async () => {
    bitmapCalls += 1;
    return { width: 1024, height: 768, close: () => undefined };
  });
  patchGlobal(
    t,
    'OffscreenCanvas',
    class {
      width: number;

      height: number;

      constructor(w: number, h: number) {
        canvasConstructed += 1;
        this.width = w;
        this.height = h;
      }

      // eslint-disable-next-line class-methods-use-this
      getContext() {
        return {
          imageSmoothingEnabled: false,
          imageSmoothingQuality: 'low',
          drawImage: () => undefined,
        };
      }

      // eslint-disable-next-line class-methods-use-this
      async convertToBlob() {
        return new Blob(['reduced'], { type: 'image/jpeg' });
      }
    }
  );

  // 1. Thumbnailed image is always skipped regardless of dimensions.
  const thumbOriginal = makeStaticJpegBlob();
  const thumbResult = await downscaleInlineImage(thumbOriginal, {
    sourceKind: 'thumbnail',
    naturalWidth: 4032,
    naturalHeight: 3024,
  });
  assert.equal(thumbResult.downscaled, false);
  assert.equal(thumbResult.blob, thumbOriginal);

  // 2. Normal-sized full image (<= 2048px and <= 4MP) is skipped with zero work.
  const normalOriginal = makeStaticJpegBlob();
  const normalResult = await downscaleInlineImage(normalOriginal, {
    sourceKind: 'full',
    naturalWidth: 2000,
    naturalHeight: 2000,
  });
  assert.equal(normalResult.downscaled, false);
  assert.equal(normalResult.blob, normalOriginal);

  // 3. Metadata-marked animated image is skipped.
  const metaAnimOriginal = makeStaticPngBlob(4000, 3000);
  const metaAnimResult = await downscaleInlineImage(metaAnimOriginal, {
    sourceKind: 'full',
    knownAnimated: true,
    naturalWidth: 4000,
    naturalHeight: 3000,
  });
  assert.equal(metaAnimResult.downscaled, false);
  assert.equal(metaAnimResult.blob, metaAnimOriginal);

  // 4. GIF/APNG MIME or extension is skipped.
  const gifMimeResult = await downscaleInlineImage(metaAnimOriginal, {
    sourceKind: 'full',
    mimeType: 'image/gif',
    naturalWidth: 4000,
    naturalHeight: 3000,
  });
  assert.equal(gifMimeResult.downscaled, false);
  assert.equal(gifMimeResult.blob, metaAnimOriginal);

  // 5. Byte-detected animated GIF, APNG, animated WebP, and animated AVIF are skipped untouched.
  const animatedBlobs = [
    makeAnimatedGifBlob(3000, 3000),
    makeApngBlob(3000, 3000),
    makeAnimatedWebpBlob(3000, 3000),
    makeAnimatedAvifBlob(),
  ];
  await Promise.all(
    animatedBlobs.map(async (animatedBlob) => {
      const result = await downscaleInlineImage(animatedBlob, {
        sourceKind: 'full',
        knownAnimated: false,
        naturalWidth: 3000,
        naturalHeight: 3000,
      });
      assert.equal(result.downscaled, false);
      assert.equal(result.blob, animatedBlob);
    })
  );

  assert.equal(bitmapCalls, 0);
  assert.equal(canvasConstructed, 0);
});

test('oversized static image downscales via createImageBitmap + OffscreenCanvas with cleanup', async (t) => {
  faithfulCanvas(t);
  const bitmapOptionsSeen: Array<ImageBitmapOptions | undefined> = [];
  let bitmapClosed = 0;
  const canvases: Array<{
    initialWidth: number;
    initialHeight: number;
    width: number;
    height: number;
    drawnArgs: unknown[];
    convertOptions?: { type?: string; quality?: number };
  }> = [];

  patchGlobal(t, 'createImageBitmap', async (_blob: Blob, options?: ImageBitmapOptions) => {
    bitmapOptionsSeen.push(options);
    return {
      width: options?.resizeWidth ?? 4032,
      height: options?.resizeHeight ?? 3024,
      close: () => {
        bitmapClosed += 1;
      },
    };
  });

  patchGlobal(
    t,
    'OffscreenCanvas',
    class {
      width: number;

      height: number;

      record: (typeof canvases)[number];

      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
        this.record = {
          initialWidth: w,
          initialHeight: h,
          width: w,
          height: h,
          drawnArgs: [],
        };
        canvases.push(this.record);
      }

      getContext() {
        return {
          imageSmoothingEnabled: false,
          imageSmoothingQuality: 'low',
          drawImage: (...args: unknown[]) => {
            this.record.drawnArgs = args;
          },
        };
      }

      async convertToBlob(opts?: { type?: string; quality?: number }) {
        this.record.convertOptions = opts;
        return new Blob(['downscaled-jpeg-bytes'], { type: opts?.type ?? 'image/jpeg' });
      }
    }
  );

  // Wrap OffscreenCanvas setter tracking by reading final instance dimensions via prototype proxy.
  const trackedInstances: Array<{ width: number; height: number }> = [];
  const BaseOffscreen = globalThis.OffscreenCanvas;
  patchGlobal(
    t,
    'OffscreenCanvas',
    class extends BaseOffscreen {
      constructor(w: number, h: number) {
        super(w, h);
        trackedInstances.push(this);
      }
    }
  );

  const original = makeStaticJpegBlob();
  const result = await downscaleInlineImage(original, {
    sourceKind: 'full',
    mimeType: 'image/jpeg',
    naturalWidth: 4032,
    naturalHeight: 3024,
    box: resolveInlinePreviewBox(400, 300, 1),
  });

  assert.equal(result.downscaled, true);
  assert.notEqual(result.blob, original);
  assert.equal(result.blob.type, 'image/jpeg');
  assert.equal(result.width, 1024);
  assert.equal(result.height, 768);
  assert.deepEqual(bitmapOptionsSeen[0], {
    resizeWidth: 1024,
    resizeHeight: 768,
    resizeQuality: 'high',
    imageOrientation: 'from-image',
  });
  assert.equal(bitmapClosed, 1);
  assert.equal(canvases.length, 1);
  assert.equal(canvases[0].initialWidth, 1024);
  assert.equal(canvases[0].initialHeight, 768);
  assert.equal(trackedInstances[0].width, 0);
  assert.equal(trackedInstances[0].height, 0);
});

test('portrait oversized PNG preserves aspect ratio and falls back to HTMLCanvasElement with cleanup', async (t) => {
  faithfulCanvas(t);
  let bitmapClosed = 0;
  patchGlobal(t, 'OffscreenCanvas', undefined);
  patchGlobal(t, 'createImageBitmap', async (_blob: Blob, options?: ImageBitmapOptions) => {
    // Simulate a browser rejecting resize options on the first attempts so fallback is exercised.
    if (options && ('resizeWidth' in options || 'imageOrientation' in options)) {
      throw new TypeError('Unsupported ImageBitmapOptions');
    }
    return {
      width: 3000,
      height: 4000,
      close: () => {
        bitmapClosed += 1;
      },
    };
  });

  const mockCanvas = {
    width: 0,
    height: 0,
    drawnSize: { width: 0, height: 0 },
    requestedTypes: [] as string[],
    getContext() {
      return {
        imageSmoothingEnabled: false,
        imageSmoothingQuality: 'low',
        drawImage: (_src: unknown, _x: number, _y: number, w: number, h: number) => {
          mockCanvas.drawnSize = { width: w, height: h };
        },
      };
    },
    toBlob(callback: (value: Blob | null) => void, type?: string) {
      mockCanvas.requestedTypes.push(type ?? '');
      // Simulate WebP unsupported (null) so PNG alpha fallback is verified.
      if (type === 'image/webp') {
        callback(null);
        return;
      }
      callback(new Blob(['png-preview'], { type: 'image/png' }));
    },
  };
  patchGlobal(t, 'document', {
    createElement: (tag: string) => {
      assert.equal(tag, 'canvas');
      return mockCanvas;
    },
  });

  const original = makeStaticPngBlob(3000, 4000);
  const result = await downscaleInlineImage(original, {
    sourceKind: 'full',
    mimeType: 'image/png',
    box: { width: 1200, height: 1600 },
  });

  assert.equal(result.downscaled, true);
  assert.equal(result.width, 1200);
  assert.equal(result.height, 1600);
  assert.deepEqual(mockCanvas.drawnSize, { width: 1200, height: 1600 });
  assert.deepEqual(mockCanvas.requestedTypes, ['image/webp', 'image/png']);
  assert.equal(result.blob.type, 'image/png');
  assert.equal(bitmapClosed, 1);
  assert.equal(mockCanvas.width, 0);
  assert.equal(mockCanvas.height, 0);
});

test('gracefully falls back to original Blob when canvas/ImageBitmap is unavailable or fails', async (t) => {
  faithfulCanvas(t);
  const original = makeStaticJpegBlob();

  // Case 1: No OffscreenCanvas and no document (Node / jsdom without canvas).
  patchGlobal(t, 'OffscreenCanvas', undefined);
  patchGlobal(t, 'document', undefined);
  patchGlobal(t, 'createImageBitmap', undefined);
  patchGlobal(t, 'Image', undefined);

  const noEnvResult = await downscaleInlineImage(original, {
    sourceKind: 'full',
    naturalWidth: 4032,
    naturalHeight: 3024,
  });
  assert.equal(noEnvResult.downscaled, false);
  assert.equal(noEnvResult.blob, original);

  // Case 2: createImageBitmap rejects and Image is absent.
  patchGlobal(t, 'createImageBitmap', async () => {
    throw new Error('decode failed');
  });
  patchGlobal(t, 'document', {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => null,
    }),
  });
  const decodeFailResult = await downscaleInlineImage(original, {
    sourceKind: 'full',
    naturalWidth: 4032,
    naturalHeight: 3024,
  });
  assert.equal(decodeFailResult.downscaled, false);
  assert.equal(decodeFailResult.blob, original);

  // Case 3: Canvas getContext returns null; bitmap is still closed and canvas dimensions zeroed.
  let bitmapClosed = 0;
  patchGlobal(t, 'createImageBitmap', async () => ({
    width: 1024,
    height: 768,
    close: () => {
      bitmapClosed += 1;
    },
  }));
  const brokenCanvas = {
    width: 0,
    height: 0,
    getContext: () => null,
  };
  patchGlobal(t, 'document', {
    createElement: () => brokenCanvas,
  });

  const noCtxResult = await downscaleInlineImage(original, {
    sourceKind: 'full',
    naturalWidth: 4032,
    naturalHeight: 3024,
  });
  assert.equal(noCtxResult.downscaled, false);
  assert.equal(noCtxResult.blob, original);
  assert.equal(bitmapClosed, 1);
  assert.equal(brokenCanvas.width, 0);
  assert.equal(brokenCanvas.height, 0);
});

test('falls back to HTMLImageElement + canvas when createImageBitmap is unavailable', async (t) => {
  faithfulCanvas(t);
  patchGlobal(t, 'OffscreenCanvas', undefined);
  patchGlobal(t, 'createImageBitmap', undefined);

  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => {
    const url = `blob:test-fallback/${createdUrls.length + 1}`;
    createdUrls.push(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
  };
  t.after(() => {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  });

  let removedSrc = false;
  patchGlobal(
    t,
    'Image',
    class {
      src = '';

      naturalWidth = 4000;

      naturalHeight = 2000;

      // eslint-disable-next-line class-methods-use-this
      async decode() {
        return undefined;
      }

      // eslint-disable-next-line class-methods-use-this
      removeAttribute(attr: string) {
        if (attr === 'src') removedSrc = true;
      }
    }
  );

  const mockCanvas = {
    width: 0,
    height: 0,
    drawnSize: { width: 0, height: 0 },
    getContext() {
      return {
        imageSmoothingEnabled: false,
        imageSmoothingQuality: 'low',
        drawImage: (_src: unknown, _x: number, _y: number, w: number, h: number) => {
          mockCanvas.drawnSize = { width: w, height: h };
        },
      };
    },
    toBlob(callback: (value: Blob | null) => void, type?: string) {
      callback(new Blob(['img-fallback'], { type: type ?? 'image/jpeg' }));
    },
  };
  patchGlobal(t, 'document', {
    createElement: () => mockCanvas,
  });

  const original = makeStaticJpegBlob();
  const result = await downscaleInlineImage(original, {
    sourceKind: 'full',
    mimeType: 'image/jpeg',
    box: { width: 1200, height: 600 },
  });

  assert.equal(result.downscaled, true);
  assert.equal(result.width, 1200);
  assert.equal(result.height, 600);
  assert.deepEqual(mockCanvas.drawnSize, { width: 1200, height: 600 });
  assert.equal(removedSrc, true);
  assert.deepEqual(revokedUrls, createdUrls);
  assert.equal(mockCanvas.width, 0);
  assert.equal(mockCanvas.height, 0);
});

test('closes bitmap and skips downscale when unknown dimensions turn out within threshold', async (t) => {
  faithfulCanvas(t);
  let bitmapClosed = 0;
  let canvasConstructed = 0;
  patchGlobal(t, 'createImageBitmap', async () => ({
    width: 1600,
    height: 1200,
    close: () => {
      bitmapClosed += 1;
    },
  }));
  patchGlobal(
    t,
    'OffscreenCanvas',
    class {
      width = 0;

      height = 0;

      constructor() {
        canvasConstructed += 1;
      }
    }
  );

  const original = makeStaticJpegBlob();
  const result = await downscaleInlineImage(original, {
    sourceKind: 'full',
    mimeType: 'image/jpeg',
  });

  assert.equal(result.downscaled, false);
  assert.equal(result.blob, original);
  assert.equal(bitmapClosed, 1);
  assert.equal(canvasConstructed, 0);
});

test('a tall screenshot is reduced no narrower than its tile', async (t) => {
  faithfulCanvas(t);
  const bitmapOptionsSeen: Array<ImageBitmapOptions | undefined> = [];
  const canvasSizes: Array<{ width: number; height: number }> = [];
  patchGlobal(t, 'createImageBitmap', async (_blob: Blob, options?: ImageBitmapOptions) => {
    bitmapOptionsSeen.push(options);
    return {
      width: options?.resizeWidth ?? 1080,
      height: options?.resizeHeight ?? 6000,
      close: () => undefined,
    };
  });
  patchGlobal(
    t,
    'OffscreenCanvas',
    class {
      width: number;

      height: number;

      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
        canvasSizes.push({ width: w, height: h });
      }

      // eslint-disable-next-line class-methods-use-this
      getContext() {
        return { drawImage: () => undefined };
      }

      // eslint-disable-next-line class-methods-use-this
      async convertToBlob() {
        return new Blob(['reduced'], { type: 'image/webp' });
      }
    }
  );

  const box = resolveInlinePreviewBox(300, 400, 2);
  const result = await downscaleInlineImage(makeStaticPngBlob(1080, 6000), {
    sourceKind: 'full',
    mimeType: 'image/png',
    naturalWidth: 1080,
    naturalHeight: 6000,
    box,
  });
  assert.equal(result.downscaled, true);
  assert.ok((result.width ?? 0) >= box.width);
  assert.ok((result.height ?? 0) >= box.height);
  assert.equal(bitmapOptionsSeen[0]?.resizeWidth, result.width);
  assert.deepEqual(canvasSizes, [{ width: result.width, height: result.height }]);

  // Where the saving is not worth it, nothing is decoded or drawn.
  const untouched = makeStaticPngBlob(1080, 6000);
  const kept = await downscaleInlineImage(untouched, {
    sourceKind: 'full',
    mimeType: 'image/png',
    naturalWidth: 1080,
    naturalHeight: 6000,
    box: resolveInlinePreviewBox(300, 400, 3),
  });
  assert.equal(kept.downscaled, false);
  assert.equal(kept.blob, untouched);
  assert.equal(bitmapOptionsSeen.length, 1);
});

test('nothing is reduced when no canvas reads back faithfully', async (t) => {
  faithfulCanvas(t);
  setCanvasReadbackRoutesForTests({ offscreen: false, element: false });
  let bitmapCalls = 0;
  let canvasConstructed = 0;
  patchGlobal(t, 'createImageBitmap', async () => {
    bitmapCalls += 1;
    return { width: 4032, height: 3024, close: () => undefined };
  });
  patchGlobal(
    t,
    'OffscreenCanvas',
    class {
      constructor() {
        canvasConstructed += 1;
      }
    }
  );
  const original = makeStaticJpegBlob();
  const result = await downscaleInlineImage(original, {
    sourceKind: 'full',
    mimeType: 'image/jpeg',
    naturalWidth: 4032,
    naturalHeight: 3024,
    box: resolveInlinePreviewBox(300, 225, 1),
  });
  assert.equal(result.downscaled, false);
  assert.equal(result.blob, original);
  assert.equal(bitmapCalls, 0);
  assert.equal(canvasConstructed, 0);
});

test('only a canvas route that reads back faithfully is used', async (t) => {
  faithfulCanvas(t);
  setCanvasReadbackRoutesForTests({ offscreen: false, element: true });
  let offscreenConstructed = 0;
  patchGlobal(t, 'createImageBitmap', async (_blob: Blob, options?: ImageBitmapOptions) => ({
    width: options?.resizeWidth ?? 4032,
    height: options?.resizeHeight ?? 3024,
    close: () => undefined,
  }));
  patchGlobal(
    t,
    'OffscreenCanvas',
    class {
      constructor() {
        offscreenConstructed += 1;
      }
    }
  );
  const elementCanvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage: () => undefined }),
    toBlob(callback: (value: Blob | null) => void, type?: string) {
      callback(new Blob(['element'], { type: type ?? 'image/jpeg' }));
    },
  };
  patchGlobal(t, 'document', { createElement: () => elementCanvas });

  const result = await downscaleInlineImage(makeStaticJpegBlob(), {
    sourceKind: 'full',
    mimeType: 'image/jpeg',
    naturalWidth: 4032,
    naturalHeight: 3024,
    box: resolveInlinePreviewBox(300, 225, 1),
  });
  assert.equal(result.downscaled, true);
  assert.equal(offscreenConstructed, 0);
});
