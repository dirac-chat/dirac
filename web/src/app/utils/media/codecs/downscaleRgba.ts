// Shrinks RGBA pixels to fit a box, averaging every source pixel a target
// pixel covers. Pure, so the HEIC worker can hand back a small preview
// instead of a full-size picture.

export type Rgba = {
  width: number;
  height: number;
  data: Uint8ClampedArray<ArrayBuffer>;
};

/** The size that fits `width` x `height` into a `max` square, never larger. */
export const fitWithin = (
  width: number,
  height: number,
  max: number
): { width: number; height: number } => {
  const scale = Math.min(1, max / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
};

export const downscaleRgba = (source: Rgba, max: number): Rgba => {
  const { width: sw, height: sh, data: src } = source;
  const { width: dw, height: dh } = fitWithin(sw, sh, max);
  if (dw === sw && dh === sh) return source;
  const out = new Uint8ClampedArray(dw * dh * 4);
  const xRatio = sw / dw;
  const yRatio = sh / dh;
  for (let dy = 0; dy < dh; dy += 1) {
    const y0 = Math.floor(dy * yRatio);
    const y1 = Math.max(y0 + 1, Math.min(sh, Math.floor((dy + 1) * yRatio)));
    for (let dx = 0; dx < dw; dx += 1) {
      const x0 = Math.floor(dx * xRatio);
      const x1 = Math.max(x0 + 1, Math.min(sw, Math.floor((dx + 1) * xRatio)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let y = y0; y < y1; y += 1) {
        let at = (y * sw + x0) * 4;
        for (let x = x0; x < x1; x += 1) {
          r += src[at];
          g += src[at + 1];
          b += src[at + 2];
          a += src[at + 3];
          at += 4;
        }
      }
      const count = (y1 - y0) * (x1 - x0);
      const to = (dy * dw + dx) * 4;
      out[to] = r / count;
      out[to + 1] = g / count;
      out[to + 2] = b / count;
      out[to + 3] = a / count;
    }
  }
  return { width: dw, height: dh, data: out };
};
