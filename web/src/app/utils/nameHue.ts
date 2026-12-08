import type { UserRef } from '../../backend/protocol.gen';
import { ThemeKind } from '../hooks/themePreference';

/*
 * Name colors from profile pictures: the hue a picture is "about", and the
 * readable color a sender's name takes from it.
 *
 * Only the hue is drawn from the picture. Lightness and chroma are fixed per
 * theme kind, so names differ by hue alone and always read on the timeline.
 */

/**
 * The live member can change its picture before a timeline event's sender
 * profile refreshes. Until the member list is there, the picture the member
 * had when it last was (`lastKnown`, `null` for none) comes before the
 * event's, which can be older.
 */
export const namePictureUrl = (
  member: Pick<UserRef, 'avatarUrl'> | undefined,
  eventProfile: Pick<UserRef, 'avatarUrl'> | undefined,
  lastKnown?: string | null
): string | undefined => {
  if (member) return member.avatarUrl;
  if (lastKnown !== undefined) return lastKnown ?? undefined;
  return eventProfile?.avatarUrl;
};

/** Side of the square the picture is scaled down to before it is read. */
export const NAME_HUE_SAMPLE_SIZE = 16;
/** Number of hue buckets the colored pixels are sorted into. */
export const NAME_HUE_BUCKETS = 12;
/** Pixels with less OKLCH chroma than this are gray: background or outline. */
export const NAME_HUE_MIN_CHROMA = 0.045;
/** Pixels lighter than this OKLab lightness are near-white background. */
export const NAME_HUE_MAX_LIGHTNESS = 0.93;
/** Pixels darker than this OKLab lightness are near-black outline. */
export const NAME_HUE_MIN_LIGHTNESS = 0.16;
/** Pixels with less alpha than this (of 255) are transparent. */
export const NAME_HUE_MIN_ALPHA = 128;
/** Weight of the picture's corners against its middle (1). */
export const NAME_HUE_EDGE_WEIGHT = 0.35;
/**
 * The least share of the picture, counted by center weight, that must have
 * color. Below it the picture is grayscale or near-white and gives no hue.
 */
export const NAME_HUE_MIN_COLORED_SHARE = 0.04;
/** Half-width of the window the winning hue is refined in, in degrees. */
const REFINE_WINDOW = 18;

/**
 * Lightness and chroma (OKLCH) of a name on each theme kind. Every hue at
 * these values reaches 4.5:1 against the timeline's backgrounds of both
 * themes (`nameHue.test.ts` sweeps them), and sits near the role colors'
 * own lightness (`accessibleColor`).
 */
export const NAME_COLOR_TONE: Record<ThemeKind, { lightness: number; chroma: number }> = {
  [ThemeKind.Dark]: { lightness: 0.78, chroma: 0.12 },
  [ThemeKind.Light]: { lightness: 0.5, chroma: 0.14 },
};

const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i += 1) {
  const c = i / 255;
  SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** OKLab of an sRGB color given as 0..255 channels. */
export const srgbToOklab = (r8: number, g8: number, b8: number): [number, number, number] => {
  const r = SRGB_TO_LINEAR[r8];
  const g = SRGB_TO_LINEAR[g8];
  const b = SRGB_TO_LINEAR[b8];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
};

/** Linear sRGB (unclamped) of an OKLCH color, the hue in degrees. */
const oklchToLinear = (lightness: number, chroma: number, hue: number) => {
  const rad = (hue * Math.PI) / 180;
  const a = chroma * Math.cos(rad);
  const b = chroma * Math.sin(rad);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
};

const inGamut = (rgb: number[]) => rgb.every((c) => c >= -1e-4 && c <= 1 + 1e-4);

const toSrgb8 = (c: number) => {
  const v = Math.min(1, Math.max(0, c));
  const e = v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
  return Math.round(e * 255);
};

/**
 * The sRGB color (0..255 channels) of an OKLCH color, brought into gamut by
 * lowering its chroma only: lightness and hue stay as given.
 */
export const oklchToSrgb = (
  lightness: number,
  chroma: number,
  hue: number
): [number, number, number] => {
  let rgb = oklchToLinear(lightness, chroma, hue);
  if (!inGamut(rgb)) {
    let low = 0;
    let high = chroma;
    for (let i = 0; i < 16; i += 1) {
      const mid = (low + high) / 2;
      if (inGamut(oklchToLinear(lightness, mid, hue))) low = mid;
      else high = mid;
    }
    rgb = oklchToLinear(lightness, low, hue);
  }
  return [toSrgb8(rgb[0]), toSrgb8(rgb[1]), toSrgb8(rgb[2])];
};

const hex2 = (n: number) => n.toString(16).padStart(2, '0');

const colorCache = new Map<string, string>();

/** The color of a name whose picture has `hue`, on a theme of kind `kind`. */
export const nameColor = (hue: number, kind: ThemeKind): string => {
  const key = `${kind}:${hue}`;
  let found = colorCache.get(key);
  if (found === undefined) {
    const { lightness, chroma } = NAME_COLOR_TONE[kind];
    const [r, g, b] = oklchToSrgb(lightness, chroma, hue);
    found = `#${hex2(r)}${hex2(g)}${hex2(b)}`;
    colorCache.set(key, found);
  }
  return found;
};

const normalize = (deg: number) => ((deg % 360) + 360) % 360;
const hueDistance = (a: number, b: number) => {
  const d = Math.abs(normalize(a) - normalize(b));
  return d > 180 ? 360 - d : d;
};

/**
 * The hue a picture is about, method "vivid hue": its colored pixels (not
 * transparent, near-white, near-black or gray) sorted into hue buckets,
 * each weighted by its chroma and by how near the middle it is; the
 * heaviest bucket wins, and the result is the weighted mean hue around it.
 * `rgba` is the picture scaled down to `width` × `height`. `undefined` when
 * too little of it has color.
 */
export const extractVividHue = (
  rgba: ArrayLike<number>,
  width: number,
  height: number
): number | undefined => {
  const count = width * height;
  const hues = new Float32Array(count);
  const weights = new Float32Array(count);
  const buckets = new Float64Array(NAME_HUE_BUCKETS);
  const bucketSize = 360 / NAME_HUE_BUCKETS;
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const radius = Math.hypot(cx, cy) || 1;
  let opaque = 0;
  let colored = 0;
  let n = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      if (rgba[i + 3] >= NAME_HUE_MIN_ALPHA) {
        const d = Math.hypot(x - cx, y - cy) / radius;
        const center = 1 - (1 - NAME_HUE_EDGE_WEIGHT) * d * d;
        opaque += center;
        const [L, a, b] = srgbToOklab(rgba[i], rgba[i + 1], rgba[i + 2]);
        const chroma = Math.hypot(a, b);
        if (
          chroma >= NAME_HUE_MIN_CHROMA &&
          L <= NAME_HUE_MAX_LIGHTNESS &&
          L >= NAME_HUE_MIN_LIGHTNESS
        ) {
          colored += center;
          const hue = normalize((Math.atan2(b, a) * 180) / Math.PI);
          const weight = chroma * center;
          hues[n] = hue;
          weights[n] = weight;
          n += 1;
          buckets[Math.min(NAME_HUE_BUCKETS - 1, Math.floor(hue / bucketSize))] += weight;
        }
      }
    }
  }
  if (n === 0 || colored < opaque * NAME_HUE_MIN_COLORED_SHARE) return undefined;

  let best = 0;
  for (let k = 1; k < NAME_HUE_BUCKETS; k += 1) if (buckets[k] > buckets[best]) best = k;

  // The weighted circular mean inside the winning bucket, then once more
  // over a window around that mean, so a color that straddles two buckets
  // is not split by the boundary.
  const meanOf = (take: (hue: number) => boolean) => {
    let sx = 0;
    let sy = 0;
    for (let j = 0; j < n; j += 1) {
      if (take(hues[j])) {
        const rad = (hues[j] * Math.PI) / 180;
        sx += Math.cos(rad) * weights[j];
        sy += Math.sin(rad) * weights[j];
      }
    }
    return normalize((Math.atan2(sy, sx) * 180) / Math.PI);
  };
  const low = best * bucketSize;
  const inBucket = meanOf((hue) => hue >= low && hue < low + bucketSize);
  const refined = meanOf((hue) => hueDistance(hue, inBucket) <= REFINE_WINDOW);
  return Math.round(refined) % 360;
};

/** WCAG relative luminance of an sRGB color given as 0..255 channels. */
export const relativeLuminance = ([r, g, b]: [number, number, number]): number =>
  0.2126 * SRGB_TO_LINEAR[r] + 0.7152 * SRGB_TO_LINEAR[g] + 0.0722 * SRGB_TO_LINEAR[b];

/** WCAG contrast ratio of two sRGB colors. */
export const contrastRatio = (
  first: [number, number, number],
  second: [number, number, number]
): number => {
  const a = relativeLuminance(first);
  const b = relativeLuminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
};
