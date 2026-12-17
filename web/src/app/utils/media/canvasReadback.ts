/**
 * Whether what a canvas gives back is what was drawn on it.
 *
 * Browsers that resist fingerprinting (Firefox with
 * `privacy.resistFingerprinting`, and the browsers built on it) scramble every
 * read of a canvas: `getImageData`, `toBlob` and `convertToBlob` return noise
 * that still decodes as a picture. A picture reduced through such a canvas
 * would show as noise, so each canvas route is tried once per session with
 * known colors, and a route whose read differs is never used.
 */

export type CanvasReadbackRoutes = {
  /** `OffscreenCanvas` with `convertToBlob`. */
  offscreen: boolean;
  /** `<canvas>` with `toBlob`. */
  element: boolean;
};

const NONE: CanvasReadbackRoutes = { offscreen: false, element: false };

const PROBE_SIZE = 4;
const PROBE_TIMEOUT_MS = 3_000;
const IMAGE_DECODE_TIMEOUT_MS = 10_000;

// One opaque color per 2x2 quarter of the probe.
const PROBE_COLORS: ReadonlyArray<readonly [number, number, number]> = [
  [255, 0, 0],
  [0, 200, 0],
  [0, 0, 255],
  [17, 34, 51],
];

type Probe2d = {
  fillStyle: unknown;
  fillRect: (x: number, y: number, w: number, h: number) => void;
  drawImage: (source: CanvasImageSource, dx: number, dy: number) => void;
  getImageData: (x: number, y: number, w: number, h: number) => { data: ArrayLike<number> };
};

type ProbeCanvas = {
  /** Drops the canvas's pixels. */
  release: () => void;
  ctx: Probe2d;
  encodePng: () => Promise<Blob | null | undefined>;
};

const expectedPixel = (x: number, y: number): readonly [number, number, number] => {
  const half = PROBE_SIZE / 2;
  return PROBE_COLORS[(y < half ? 0 : 2) + (x < half ? 0 : 1)];
};

const drawProbe = (ctx: Probe2d): void => {
  const half = PROBE_SIZE / 2;
  PROBE_COLORS.forEach(([r, g, b], index) => {
    ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
    ctx.fillRect((index % 2) * half, Math.floor(index / 2) * half, half, half);
  });
};

/** Whether `data` (RGBA rows of the probe) holds exactly the probe's colors. */
export const probePixelsMatch = (data: ArrayLike<number> | undefined): boolean => {
  if (!data || data.length < PROBE_SIZE * PROBE_SIZE * 4) return false;
  for (let y = 0; y < PROBE_SIZE; y += 1) {
    for (let x = 0; x < PROBE_SIZE; x += 1) {
      const offset = (y * PROBE_SIZE + x) * 4;
      const [r, g, b] = expectedPixel(x, y);
      if (
        data[offset] !== r ||
        data[offset + 1] !== g ||
        data[offset + 2] !== b ||
        data[offset + 3] !== 255
      ) {
        return false;
      }
    }
  }
  return true;
};

export const decodeViaHtmlImage = async (
  blob: Blob,
  timeoutMs = IMAGE_DECODE_TIMEOUT_MS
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
        timer = setTimeout(() => reject(new Error('Image decode timed out')), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    return { image, cleanup };
  } catch {
    cleanup();
    return undefined;
  }
};

const makeOffscreenProbe = (): ProbeCanvas | undefined => {
  if (typeof OffscreenCanvas !== 'function') return undefined;
  const canvas = new OffscreenCanvas(PROBE_SIZE, PROBE_SIZE);
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as unknown as Probe2d | null;
  if (!ctx || typeof canvas.convertToBlob !== 'function') return undefined;
  return {
    release: () => {
      canvas.width = 0;
      canvas.height = 0;
    },
    ctx,
    encodePng: () => canvas.convertToBlob({ type: 'image/png' }),
  };
};

const makeElementProbe = (): ProbeCanvas | undefined => {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return undefined;
  }
  const canvas = document.createElement('canvas');
  canvas.width = PROBE_SIZE;
  canvas.height = PROBE_SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as unknown as Probe2d | null;
  if (!ctx || typeof canvas.toBlob !== 'function') return undefined;
  return {
    release: () => {
      canvas.width = 0;
      canvas.height = 0;
    },
    ctx,
    encodePng: () =>
      new Promise<Blob | null>((resolve) => {
        canvas.toBlob((value) => resolve(value), 'image/png');
      }),
  };
};

const release = (canvas: ProbeCanvas | undefined): void => {
  if (!canvas) return;
  try {
    canvas.release();
  } catch {
    /* Nothing to release. */
  }
};

/** Decodes `blob` and reads its pixels back through a fresh canvas of the same route. */
const readEncoded = async (
  blob: Blob,
  makeCanvas: () => ProbeCanvas | undefined
): Promise<ArrayLike<number> | undefined> => {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    const canvas = makeCanvas();
    try {
      if (!canvas) return undefined;
      canvas.ctx.drawImage(bitmap, 0, 0);
      return canvas.ctx.getImageData(0, 0, PROBE_SIZE, PROBE_SIZE).data;
    } finally {
      bitmap.close?.();
      release(canvas);
    }
  }
  const decoded = await decodeViaHtmlImage(blob, PROBE_TIMEOUT_MS);
  if (!decoded) return undefined;
  const canvas = makeCanvas();
  try {
    if (!canvas) return undefined;
    canvas.ctx.drawImage(decoded.image, 0, 0);
    return canvas.ctx.getImageData(0, 0, PROBE_SIZE, PROBE_SIZE).data;
  } finally {
    decoded.cleanup();
    release(canvas);
  }
};

/**
 * Draws known colors, reads them back directly and through an encoded PNG,
 * and says whether both reads are exactly what was drawn. Never throws.
 */
export const probeCanvasRoute = async (
  makeCanvas: () => ProbeCanvas | undefined
): Promise<boolean> => {
  let canvas: ProbeCanvas | undefined;
  try {
    canvas = makeCanvas();
    if (!canvas) return false;
    drawProbe(canvas.ctx);
    if (!probePixelsMatch(canvas.ctx.getImageData(0, 0, PROBE_SIZE, PROBE_SIZE).data)) {
      return false;
    }
    const encoded = await canvas.encodePng();
    release(canvas);
    canvas = undefined;
    if (!encoded || encoded.size <= 0) return false;
    return probePixelsMatch(await readEncoded(encoded, makeCanvas));
  } catch {
    return false;
  } finally {
    release(canvas);
  }
};

const withTimeout = (probe: Promise<boolean>): Promise<boolean> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), PROBE_TIMEOUT_MS);
    probe.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(false);
      }
    );
  });

const probeRoutes = async (): Promise<CanvasReadbackRoutes> => {
  try {
    const offscreen = await withTimeout(probeCanvasRoute(makeOffscreenProbe));
    const element = await withTimeout(probeCanvasRoute(makeElementProbe));
    return { offscreen, element };
  } catch {
    return NONE;
  }
};

let routesOnce: Promise<CanvasReadbackRoutes> | undefined;

/**
 * The canvas routes whose readback is faithful in this session, tried on the
 * first call and remembered. Never rejects.
 */
export const canvasReadbackRoutes = (): Promise<CanvasReadbackRoutes> => {
  if (!routesOnce) {
    routesOnce = probeRoutes().catch(() => NONE);
  }
  return routesOnce;
};

/** Tests only: sets the remembered answer, or with no argument forgets it. */
export const setCanvasReadbackRoutesForTests = (routes?: CanvasReadbackRoutes): void => {
  routesOnce = routes ? Promise.resolve(routes) : undefined;
};
