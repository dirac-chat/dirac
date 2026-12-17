import { ThemeKind } from '../hooks/themePreference';

const XN = 0.95047;
const ZN = 1.08883;
const KE = 216 / 24389;
const KK = 24389 / 27;

type Rgba = [number, number, number, number];

const clampByte = (v: number): number => Math.min(255, Math.max(0, Math.round(v)));

const toHex = (r: number, g: number, b: number, a: number): string => {
  const hex = (n: number) => clampByte(n).toString(16).padStart(2, '0');
  const base = `#${hex(r)}${hex(g)}${hex(b)}`;
  return a < 1 ? `${base}${hex(a * 255)}` : base;
};

const parseRgbChannel = (raw: string): number | null => {
  const s = raw.trim();
  const v = s.endsWith('%') ? (parseFloat(s) / 100) * 255 : parseFloat(s);
  return Number.isFinite(v) ? clampByte(v) : null;
};

const parseAlpha = (raw?: string): number | null => {
  if (raw === undefined) return 1;
  const s = raw.trim();
  const v = s.endsWith('%') ? parseFloat(s) / 100 : parseFloat(s);
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null;
};

const hslToRgb = (h: number, s: number, l: number): [number, number, number] => {
  const hue = (((h % 360) + 360) % 360) / 360;
  if (s === 0) {
    const v = l * 255;
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const ch = (t: number) => {
    const u = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (u < 1 / 6) return p + (q - p) * 6 * u;
    if (u < 1 / 2) return q;
    if (u < 2 / 3) return p + (q - p) * (2 / 3 - u) * 6;
    return p;
  };
  return [ch(hue + 1 / 3) * 255, ch(hue) * 255, ch(hue - 1 / 3) * 255];
};

let probeCtx: CanvasRenderingContext2D | null | undefined;
const parseNamedColor = (value: string): Rgba | null => {
  if (typeof document === 'undefined' || !/^[a-z]+$/i.test(value)) return null;
  if (probeCtx === undefined) {
    probeCtx = document.createElement('canvas').getContext('2d');
  }
  if (!probeCtx) return null;
  probeCtx.fillStyle = '#010203';
  probeCtx.fillStyle = value;
  const first = probeCtx.fillStyle;
  if (first === '#010203') {
    probeCtx.fillStyle = '#040506';
    probeCtx.fillStyle = value;
    if (probeCtx.fillStyle === '#040506') return null;
  }
  return parseColor(probeCtx.fillStyle);
};

const parseColor = (input: string): Rgba | null => {
  const s = input.trim();
  if (!s) return null;
  if (s.startsWith('#')) {
    const h = s.slice(1);
    if (!/^[0-9a-f]+$/i.test(h)) return null;
    if (h.length === 3 || h.length === 4) {
      const [r, g, b, a] = [...h].map((c) => parseInt(c + c, 16));
      return [r, g, b, a === undefined ? 1 : a / 255];
    }
    if (h.length === 6 || h.length === 8) {
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      return [r, g, b, a];
    }
    return null;
  }
  const rgbMatch = s.match(/^rgba?\(\s*([^)]+)\s*\)$/i);
  if (rgbMatch) {
    const parts = rgbMatch[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length !== 3 && parts.length !== 4) return null;
    const r = parseRgbChannel(parts[0]);
    const g = parseRgbChannel(parts[1]);
    const b = parseRgbChannel(parts[2]);
    const a = parseAlpha(parts[3]);
    return r !== null && g !== null && b !== null && a !== null ? [r, g, b, a] : null;
  }
  const hslMatch = s.match(/^hsla?\(\s*([^)]+)\s*\)$/i);
  if (hslMatch) {
    const parts = hslMatch[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length !== 3 && parts.length !== 4) return null;
    const h = parseFloat(parts[0]);
    const sat = parseFloat(parts[1]) / 100;
    const lit = parseFloat(parts[2]) / 100;
    const a = parseAlpha(parts[3]);
    if (!Number.isFinite(h) || !Number.isFinite(sat) || !Number.isFinite(lit) || a === null) {
      return null;
    }
    const [r, g, b] = hslToRgb(h, Math.min(1, Math.max(0, sat)), Math.min(1, Math.max(0, lit)));
    return [r, g, b, a];
  }
  return parseNamedColor(s);
};

const toLinear = (c: number): number =>
  c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;

const toCompanded = (c: number): number => {
  const sign = Math.sign(c);
  const abs = Math.abs(c);
  return (abs <= 0.0031308 ? abs * 12.92 : 1.055 * abs ** (1 / 2.4) - 0.055) * sign;
};

const rgbToLab = (r: number, g: number, b: number): [number, number, number] => {
  const lr = toLinear(r / 255);
  const lg = toLinear(g / 255);
  const lb = toLinear(b / 255);
  const xr = (lr * 0.4124564390896922 + lg * 0.357576077643909 + lb * 0.18043748326639894) / XN;
  const yr = lr * 0.21267285140562253 + lg * 0.715152155287818 + lb * 0.07217499330655958;
  const zr = (lr * 0.0193338955823293 + lg * 0.11919202588130297 + lb * 0.9503040785363679) / ZN;
  const f = (t: number) => (t > KE ? Math.cbrt(t) : (KK * t + 16) / 116);
  const fx = f(xr);
  const fy = f(yr);
  const fz = f(zr);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
};

const labToRgb = (L: number, a: number, b: number): [number, number, number] => {
  const fy = (L + 16) / 116;
  const fx = a / 500 + fy;
  const fz = fy - b / 200;
  const fx3 = fx * fx * fx;
  const fz3 = fz * fz * fz;
  const x = (fx3 > KE ? fx3 : (116 * fx - 16) / KK) * XN;
  const y = L > 8 ? fy * fy * fy : L / KK;
  const z = (fz3 > KE ? fz3 : (116 * fz - 16) / KK) * ZN;
  const r = toCompanded(x * 3.2404541621141045 + y * -1.5371385127977166 + z * -0.498531409556016);
  const g = toCompanded(x * -0.9692660305051868 + y * 1.8760108454466942 + z * 0.041556017530349834);
  const bl = toCompanded(x * 0.055643430959114726 + y * -0.2040259135167538 + z * 1.0572251882231791);
  return [r * 255, g * 255, bl * 255];
};

export const accessibleColor = (themeKind: ThemeKind, color: string): string => {
  const parsed = parseColor(color);
  if (!parsed) return color;

  const [r, g, b, alpha] = parsed;
  const [L, a, labB] = rgbToLab(r, g, b);
  let lightness = L;
  if (themeKind === ThemeKind.Dark && lightness < 60) {
    lightness = 60;
  }
  if (themeKind === ThemeKind.Light && lightness > 50) {
    lightness = 50;
  }

  if (lightness === L) return toHex(r, g, b, alpha);
  const [nr, ng, nb] = labToRgb(lightness, a, labB);
  return toHex(nr, ng, nb, alpha);
};
