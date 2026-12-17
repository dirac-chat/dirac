/* eslint-disable max-classes-per-file */
import assert from 'node:assert/strict';
import test, { TestContext } from 'node:test';
import {
  canvasReadbackRoutes,
  probePixelsMatch,
  setCanvasReadbackRoutesForTests,
} from './canvasReadback';

const patchedKeysByTest = new WeakMap<TestContext, Set<string>>();

// Remembers each global's own value once per test, however often it is patched.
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
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
};

type Scramble = (data: Uint8ClampedArray) => Uint8ClampedArray;
const faithful: Scramble = (data) => data;
// What a browser resisting fingerprinting hands back: noise of the right size.
const noise: Scramble = (data) => data.map((_, index) => (index * 97 + 13) % 256);

// Pixels of encoded "PNG" blobs, by blob.
const encodedPixels = new WeakMap<Blob, Uint8ClampedArray>();

class FakeContext {
  fillStyle: unknown = '';

  private readonly canvas: { width: number; height: number; pixels: Uint8ClampedArray };

  private readonly scrambleRead: Scramble;

  constructor(
    canvas: { width: number; height: number; pixels: Uint8ClampedArray },
    scrambleRead: Scramble
  ) {
    this.canvas = canvas;
    this.scrambleRead = scrambleRead;
  }

  fillRect(x: number, y: number, w: number, h: number) {
    const match = /rgb\((\d+), (\d+), (\d+)\)/.exec(String(this.fillStyle));
    assert.ok(match);
    for (let row = y; row < y + h; row += 1) {
      for (let col = x; col < x + w; col += 1) {
        const offset = (row * this.canvas.width + col) * 4;
        this.canvas.pixels.set([Number(match[1]), Number(match[2]), Number(match[3]), 255], offset);
      }
    }
  }

  drawImage(source: { pixels: Uint8ClampedArray }) {
    this.canvas.pixels.set(source.pixels.subarray(0, this.canvas.pixels.length));
  }

  getImageData() {
    return { data: this.scrambleRead(this.canvas.pixels.slice()) };
  }
}

const installCanvases = (
  t: TestContext,
  routes: {
    offscreen?: { read: Scramble; encode: Scramble } | 'throws';
    element?: { read: Scramble; encode: Scramble } | 'throws';
  }
) => {
  const make = (mode: { read: Scramble; encode: Scramble } | 'throws', w: number, h: number) => {
    const canvas = {
      width: w,
      height: h,
      pixels: new Uint8ClampedArray(w * h * 4),
    };
    const getContext = () => {
      if (mode === 'throws') throw new Error('canvas blocked');
      return new FakeContext(canvas, mode.read);
    };
    const encode = () => {
      if (mode === 'throws') throw new Error('canvas blocked');
      const blob = new Blob(['png'], { type: 'image/png' });
      encodedPixels.set(blob, mode.encode(canvas.pixels.slice()));
      return blob;
    };
    return { canvas, getContext, encode };
  };

  const { offscreen, element } = routes;
  const elementMode = element;
  patchGlobal(
    t,
    'OffscreenCanvas',
    offscreen
      ? class {
          width: number;

          height: number;

          private readonly made: ReturnType<typeof make>;

          constructor(w: number, h: number) {
            this.width = w;
            this.height = h;
            this.made = make(offscreen as NonNullable<typeof offscreen>, w, h);
          }

          getContext() {
            return this.made.getContext();
          }

          async convertToBlob() {
            return this.made.encode();
          }
        }
      : undefined
  );
  patchGlobal(
    t,
    'document',
    elementMode
      ? {
          createElement: () => {
            let made: ReturnType<typeof make> | undefined;
            const el = {
              width: 0,
              height: 0,
              getContext: () => {
                made = made ?? make(elementMode, el.width, el.height);
                return made.getContext();
              },
              toBlob: (callback: (value: Blob | null) => void) => {
                made = made ?? make(elementMode, el.width, el.height);
                callback(made.encode());
              },
            };
            return el;
          },
        }
      : undefined
  );
  patchGlobal(t, 'createImageBitmap', async (blob: Blob) => {
    const pixels = encodedPixels.get(blob);
    if (!pixels) throw new Error('not a picture');
    return { width: 4, height: 4, pixels, close: () => undefined };
  });
};

// Each test starts the check afresh, and leaves it forgotten.
const fresh = (t: TestContext): void => {
  setCanvasReadbackRoutesForTests();
  t.after(() => setCanvasReadbackRoutesForTests());
};

test('probePixelsMatch accepts the probe colors only', () => {
  const quarter = (x: number, y: number) =>
    [
      [255, 0, 0],
      [0, 200, 0],
      [0, 0, 255],
      [17, 34, 51],
    ][(y < 2 ? 0 : 2) + (x < 2 ? 0 : 1)];
  const data = new Uint8ClampedArray(64);
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) data.set([...quarter(x, y), 255], (y * 4 + x) * 4);
  }
  assert.equal(probePixelsMatch(data), true);
  const off = data.slice();
  off[5] += 1;
  assert.equal(probePixelsMatch(off), false);
  assert.equal(probePixelsMatch(new Uint8ClampedArray(64)), false);
  assert.equal(probePixelsMatch(data.subarray(0, 60)), false);
  assert.equal(probePixelsMatch(undefined), false);
});

test('both routes are used when they read back what was drawn', async (t) => {
  fresh(t);
  const exact = { read: faithful, encode: faithful };
  installCanvases(t, { offscreen: exact, element: exact });
  assert.deepEqual(await canvasReadbackRoutes(), { offscreen: true, element: true });
});

test('a canvas that scrambles reads is refused', async (t) => {
  fresh(t);
  installCanvases(t, {
    offscreen: { read: noise, encode: noise },
    element: { read: noise, encode: noise },
  });
  assert.deepEqual(await canvasReadbackRoutes(), { offscreen: false, element: false });
});

test('a canvas that scrambles only what it encodes is refused', async (t) => {
  fresh(t);
  installCanvases(t, {
    offscreen: { read: faithful, encode: noise },
    element: { read: faithful, encode: faithful },
  });
  assert.deepEqual(await canvasReadbackRoutes(), { offscreen: false, element: true });
});

test('the check never throws, and is made once per session', async (t) => {
  fresh(t);
  installCanvases(t, { offscreen: 'throws', element: 'throws' });
  const first = canvasReadbackRoutes();
  assert.equal(canvasReadbackRoutes(), first);
  assert.deepEqual(await first, { offscreen: false, element: false });

  setCanvasReadbackRoutesForTests();
  installCanvases(t, {});
  assert.deepEqual(await canvasReadbackRoutes(), { offscreen: false, element: false });
});
