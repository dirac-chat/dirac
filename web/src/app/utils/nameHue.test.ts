import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ThemeKind } from '../hooks/themePreference';
import {
  contrastRatio,
  extractVividHue,
  NAME_COLOR_TONE,
  NAME_HUE_SAMPLE_SIZE,
  nameColor,
  namePictureUrl,
  oklchToSrgb,
  srgbToOklab,
} from './nameHue';

type RGBA = [number, number, number, number];
const SIZE = NAME_HUE_SAMPLE_SIZE;

/** A synthetic picture: `paint(x, y)` gives each pixel. */
const picture = (paint: (x: number, y: number) => RGBA) => {
  const data = new Uint8ClampedArray(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y += 1)
    for (let x = 0; x < SIZE; x += 1) data.set(paint(x, y), (y * SIZE + x) * 4);
  return data;
};

const hueOf = (r: number, g: number, b: number) => {
  const [, a, bb] = srgbToOklab(r, g, b);
  return ((((Math.atan2(bb, a) * 180) / Math.PI) % 360) + 360) % 360;
};

const hueDistance = (a: number, b: number) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

const near = (actual: number | undefined, expected: number, tolerance = 4) => {
  assert.notEqual(actual, undefined);
  assert.ok(
    hueDistance(actual as number, expected) <= tolerance,
    `hue ${actual} is not within ${tolerance} of ${expected}`
  );
};

test('name colors follow the live member picture when a timeline profile is stale', () => {
  const eventProfile = { avatarUrl: 'mxc://example.test/old' };
  const member = { avatarUrl: 'mxc://example.test/new' };
  assert.equal(namePictureUrl(member, eventProfile), member.avatarUrl);
  assert.equal(namePictureUrl({}, eventProfile), undefined);
  assert.equal(namePictureUrl(undefined, eventProfile), eventProfile.avatarUrl);
});

test('a flat colored picture gives its own hue', () => {
  near(
    extractVividHue(
      picture(() => [40, 160, 90, 255]),
      SIZE,
      SIZE
    ),
    hueOf(40, 160, 90),
    1
  );
  near(
    extractVividHue(
      picture(() => [70, 90, 220, 255]),
      SIZE,
      SIZE
    ),
    hueOf(70, 90, 220),
    1
  );
});

test('a small vivid subject on a large gray or white ground gives the subject', () => {
  // A 5 × 5 orange subject (10% of the picture) in the middle.
  const subject = (ground: RGBA) =>
    picture((x, y) => (x >= 6 && x < 11 && y >= 6 && y < 11 ? [235, 120, 30, 255] : ground));
  near(extractVividHue(subject([255, 255, 255, 255]), SIZE, SIZE), hueOf(235, 120, 30), 1);
  near(extractVividHue(subject([128, 128, 128, 255]), SIZE, SIZE), hueOf(235, 120, 30), 1);
  near(extractVividHue(subject([20, 20, 20, 255]), SIZE, SIZE), hueOf(235, 120, 30), 1);
});

test('of two colors, the larger and more vivid share wins', () => {
  // Left 60% vivid blue, right 40% vivid red: blue.
  near(
    extractVividHue(
      picture((x) => (x < 10 ? [30, 80, 230, 255] : [220, 30, 40, 255])),
      SIZE,
      SIZE
    ),
    hueOf(30, 80, 230),
    1
  );
  // Left 60% dull olive, right 40% vivid magenta: chroma weighs more than area.
  near(
    extractVividHue(
      picture((x) => (x < 10 ? [120, 125, 100, 255] : [220, 30, 200, 255])),
      SIZE,
      SIZE
    ),
    hueOf(220, 30, 200),
    1
  );
  // The middle half against the outer half, equally vivid: the middle wins.
  const inner = oklchToSrgb(0.65, 0.14, 145);
  const outer = oklchToSrgb(0.65, 0.14, 330);
  let innerCount = 0;
  const middle = picture((x, y) => {
    const inside = Math.hypot(x - 7.5, y - 7.5) < 6.4;
    if (inside) innerCount += 1;
    return inside ? [...inner, 255] : [...outer, 255];
  });
  assert.ok(innerCount <= (SIZE * SIZE) / 2, `the middle is ${innerCount} pixels`);
  near(extractVividHue(middle, SIZE, SIZE), 145, 2);
});

test('grayscale, near-white, near-black and transparent pictures give no hue', () => {
  assert.equal(
    extractVividHue(
      picture((x, y) => {
        const v = (x * 16 + y) % 256;
        return [v, v, v, 255];
      }),
      SIZE,
      SIZE
    ),
    undefined
  );
  assert.equal(
    extractVividHue(
      picture(() => [250, 248, 252, 255]),
      SIZE,
      SIZE
    ),
    undefined
  );
  assert.equal(
    extractVividHue(
      picture(() => [8, 4, 10, 255]),
      SIZE,
      SIZE
    ),
    undefined
  );
  assert.equal(
    extractVividHue(
      picture(() => [230, 20, 20, 0]),
      SIZE,
      SIZE
    ),
    undefined
  );
  // Colored pixels that are transparent do not count; a gray opaque rest is gray.
  assert.equal(
    extractVividHue(
      picture((x) => (x < 8 ? [230, 20, 20, 10] : [90, 90, 90, 255])),
      SIZE,
      SIZE
    ),
    undefined
  );
  // A speck of color on a white picture is too little.
  assert.equal(
    extractVividHue(
      picture((x, y) => (x === 0 && y === 0 ? [230, 20, 20, 255] : [255, 255, 255, 255])),
      SIZE,
      SIZE
    ),
    undefined
  );
});

test('hues on both sides of 0 degrees average across the wrap, not through 180', () => {
  // Pinks just below and just above 0 degrees of OKLCH hue.
  const below = oklchToSrgb(0.6, 0.15, 352);
  const above = oklchToSrgb(0.6, 0.15, 8);
  const mixed = picture((x) => (x % 2 ? [...below, 255] : [...above, 255]));
  near(extractVividHue(mixed, SIZE, SIZE), 0, 4);
});

test('a color that straddles a bucket boundary is not split by it', () => {
  // 29 and 31 degrees lie in two 30-degree buckets.
  const a = oklchToSrgb(0.65, 0.15, 28);
  const b = oklchToSrgb(0.65, 0.15, 32);
  near(
    extractVividHue(
      picture((x) => (x % 2 ? [...a, 255] : [...b, 255])),
      SIZE,
      SIZE
    ),
    30,
    2
  );
});

// The backgrounds names are drawn on, read from the themes the app ships.
const themeSource = readFileSync(
  new URL('../../../folds/src/theme/color.css.ts', import.meta.url),
  'utf8'
);
const colorsSource = readFileSync(new URL('../../colors.css.ts', import.meta.url), 'utf8');

const hexToRgb = (hex: string): [number, number, number] => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
];

const themeBlock = (source: string, marker: string) => {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `no ${marker} in the theme source`);
  const next = source.indexOf('createGlobalTheme', start + marker.length);
  return source.slice(start, next < 0 ? undefined : next);
};

const roleColor = (block: string, role: string, key: string) => {
  const roleAt = block.indexOf(`${role}: {`);
  assert.ok(roleAt >= 0, `no ${role} in the theme`);
  const match = new RegExp(`${key}: "(#[0-9A-Fa-f]{6})"`).exec(block.slice(roleAt));
  assert.ok(match, `no ${role}.${key} in the theme`);
  return hexToRgb(match[1]);
};

const over = (
  ground: [number, number, number],
  [r, g, b, a]: number[]
): [number, number, number] => [
  Math.round(r * a + ground[0] * (1 - a)),
  Math.round(g * a + ground[1] * (1 - a)),
  Math.round(b * a + ground[2] * (1 - a)),
];

const mentionSurface = (themeMarker: string) => {
  const block = colorsSource.slice(colorsSource.indexOf(themeMarker));
  const match = /MentionSurface: 'rgba\((\d+), (\d+), (\d+), ([\d.]+)\)'/.exec(block);
  assert.ok(match, 'no mention surface');
  return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
};

const backgrounds = (kind: ThemeKind) => {
  const marker = kind === ThemeKind.Light ? 'lightTheme}`' : 'darkTheme}`';
  const block = themeBlock(themeSource, marker);
  const surface = roleColor(block, 'Surface', 'Container');
  const grounds = [
    surface,
    roleColor(block, 'Surface', 'ContainerHover'),
    roleColor(block, 'Background', 'Container'),
    roleColor(block, 'SurfaceVariant', 'Container'),
  ];
  // The mentioned message's surface, a tint over the timeline.
  const colorsMarker = kind === ThemeKind.Light ? 'lightTheme' : 'darkTheme';
  grounds.push(over(surface, mentionSurface(colorsMarker)));
  return grounds;
};

[ThemeKind.Light, ThemeKind.Dark].forEach((kind) => {
  test(`every hue reaches 4.5:1 on the ${kind} theme's backgrounds`, () => {
    const grounds = backgrounds(kind);
    const ratios = Array.from({ length: 360 }, (_, hue) => {
      const name = hexToRgb(nameColor(hue, kind));
      return Math.min(
        ...grounds.map((ground) => {
          const ratio = contrastRatio(name, ground);
          assert.ok(ratio >= 4.5, `hue ${hue} on ${ground}: ${ratio.toFixed(2)}`);
          return ratio;
        })
      );
    });
    assert.ok(Math.min(...ratios) >= 4.5);
  });
});

test('the name colors keep their hue and differ by hue only', () => {
  [ThemeKind.Light, ThemeKind.Dark].forEach((kind) => {
    const { lightness } = NAME_COLOR_TONE[kind];
    for (let hue = 0; hue < 360; hue += 15) {
      const [r, g, b] = hexToRgb(nameColor(hue, kind));
      const [L, a, bb] = srgbToOklab(r, g, b);
      assert.ok(Math.abs(L - lightness) < 0.01, `lightness of ${hue} on ${kind}: ${L}`);
      const actual = ((((Math.atan2(bb, a) * 180) / Math.PI) % 360) + 360) % 360;
      assert.ok(hueDistance(actual, hue) < 3, `hue ${hue} on ${kind} came out ${actual}`);
    }
  });
});
