/**
 * Colors that senders give their text, kept readable on what is behind it in
 * each theme. What is behind a message is always near the color of its page,
 * also where it is pointed at, selected or mentions the user.
 */
export const THEMES = {
  light: { page: '#FFFFFF', spoiler: '#E1E1E1', text: '#1A1A1A', link: '#1A5CB1' },
  dark: { page: '#1E1E1E', spoiler: '#363636', text: '#E6E6E6', link: '#8AB2E4' },
} as const;
export type Theme = keyof typeof THEMES;

/**
 * The colors a sender chose for a text and for what is behind it; without the
 * second it stands on the page, or in an open spoiler.
 */
export type Ink = { color?: string; background?: string; inSpoiler?: boolean };

type Parts = [number, number, number];

const partsOf = (hex: string): Parts => {
  const digits = hex.slice(1);
  const full = digits.length === 3 ? digits.replace(/./g, '$&$&') : digits;
  return [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16)) as Parts;
};
const linear = (part: number): number => {
  const share = part / 255;
  return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
};
const lightness = (parts: Parts): number => {
  const [red, green, blue] = parts.map(linear);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};
/** From 1 for the same lightness to 21 for black on white. */
const contrast = (one: Parts, other: Parts): number => {
  const [low, high] = [lightness(one), lightness(other)].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
};
/** The two color axes of OKLab: how far a color is from gray, and towards which. */
const hueOf = (parts: Parts): [number, number] => {
  const [red, green, blue] = parts.map(linear);
  const l = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
  const m = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
  const s = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
  return [
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
};

/** With less contrast than the first, colors of hardly another hue cannot be told apart. */
const SAME = [
  { contrast: 1.45, hue: 0.14 },
  // Of nearly the same lightness, only a strong hue makes a difference.
  { contrast: 1.15, hue: 0.2 },
];
/** What a text needs to be read. */
const READABLE = 4.5;

const hardlyDiffer = (one: Parts, other: Parts): boolean => {
  const light = contrast(one, other);
  if (light >= SAME[0].contrast) return false;
  const [a, b] = [hueOf(one), hueOf(other)];
  const hue = Math.hypot(a[0] - b[0], a[1] - b[1]);
  return SAME.some((same) => light < same.contrast && hue < same.hue);
};

/**
 * The color to show a text in, in this theme: undefined where the sender's own
 * choice stays, else as near to it as can be read.
 */
export const readableColor = (
  { color, background, inSpoiler }: Ink,
  theme: Theme
): string | undefined => {
  const { page, spoiler, text } = THEMES[theme];
  const front = partsOf(color ?? text);
  const back = partsOf(background ?? (inSpoiler ? spoiler : page));
  if (!hardlyDiffer(front, back)) return undefined;
  const ends = (background ? ['#FFFFFF', '#000000'] : [text]).map(partsOf);
  const [end] = ends.sort((one, other) => contrast(other, back) - contrast(one, back));
  for (let step = 1; step < 10; step += 1) {
    const mixed = front.map((part, at) =>
      Math.round(part + ((end[at] - part) * step) / 10)
    ) as Parts;
    if (contrast(mixed, back) >= READABLE) return `rgb(${mixed.join(', ')})`;
  }
  return `rgb(${end.join(', ')})`;
};

const HEX = /^#(?:[0-9a-f]{3}){1,2}$/i;
let names: CanvasRenderingContext2D | null | undefined;

/** A color that a `font` element names, as its digits; undefined when it names none. */
export const namedColor = (name: string): string | undefined => {
  const given = name.trim();
  if (HEX.test(given)) return given;
  if (/^[0-9a-f]{6}$/i.test(given)) return `#${given}`;
  if (!/^[a-z]+$/i.test(given) || typeof document === 'undefined') return undefined;
  if (names === undefined) names = document.createElement('canvas').getContext('2d');
  if (!names) return undefined;
  names.fillStyle = '#010203';
  names.fillStyle = given;
  const found = names.fillStyle;
  return HEX.test(found) && found !== '#010203' ? found : undefined;
};
