// The Christmas theme's drawings, as SVG text for backgrounds of its styles.

const image = (svg: string) => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
const svg = (width: number, height: number, inside: string, more = '') =>
  image(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" ${more}>${inside}</svg>`
  );

/**
 * A Santa hat for the upper left corner of a picture, its tip hanging over
 * the outer side. Its outline keeps the white fur apart from a white page or
 * a white picture.
 */
export const HAT = svg(
  72,
  64,
  `<defs>
    <linearGradient id="r" x1="0.1" y1="0" x2="0.9" y2="1">
      <stop offset="0" stop-color="#EE4A4C"/><stop offset="0.55" stop-color="#D32B33"/><stop offset="1" stop-color="#A81C27"/>
    </linearGradient>
    <linearGradient id="w" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#FFFFFF"/><stop offset="0.6" stop-color="#F6F8FA"/><stop offset="1" stop-color="#D3DCE4"/>
    </linearGradient>
    <radialGradient id="p" cx="0.38" cy="0.32" r="0.75">
      <stop offset="0" stop-color="#FFFFFF"/><stop offset="0.6" stop-color="#F4F7F9"/><stop offset="1" stop-color="#CBD6DF"/>
    </radialGradient>
  </defs>
  <g transform="rotate(-24 38 40)" stroke-linejoin="round">
    <path d="M17 41C17 27 25 9 41 7.5C54 6.5 61 22 62 41Z" fill="url(#r)" stroke="#7E1620" stroke-width="1.4"/>
    <path d="M41 7.5C27 4 13 12 9.5 28C13 30.5 16 30.5 19 28.5C22 21 29 17 38 17.5C44 17.5 46 10 41 7.5Z" fill="url(#r)" stroke="#7E1620" stroke-width="1.4"/>
    <path d="M38 17.5C31 19.5 26 26 24.5 36" fill="none" stroke="#7E1620" stroke-width="1.5" stroke-linecap="round" opacity="0.55"/>
    <path d="M49 14C53.5 20 55.5 27 56 34" fill="none" stroke="#FF8A86" stroke-width="2" stroke-linecap="round" opacity="0.6"/>
    <circle cx="13" cy="32" r="7.2" fill="url(#p)" stroke="#8D99A5" stroke-width="1.2"/>
    <path d="M17 36.5C19.5 34.8 22 36.2 24 35.4C27 34 29.5 35.8 32 35.2C35 34.2 37 35.6 40 35.2C43 34.3 45.5 35.8 48 35.3C51 34.3 53.5 35.8 56 35.3C59 34.5 62 35 64 37C67.5 40.5 67 46 63.5 48.3C61 50 58.5 48.6 56 49.2C53 50.2 50.5 48.7 48 49.2C45 50.2 42.5 48.8 40 49.3C37 50.2 34.5 48.8 32 49.2C29 50.2 26.5 48.7 24 49.2C21.5 50 18.5 49.8 16 48C12.5 45.3 13 39 17 36.5Z" fill="url(#w)" stroke="#8D99A5" stroke-width="1.2"/>
  </g>`
);

const LIGHTS = [
  { x: 14, y: 0.8, color: '#E23C40', glow: '#FF6A62' },
  { x: 40, y: 2.2, color: '#F2AE2E', glow: '#FFCB5C' },
  { x: 66, y: 2.2, color: '#2FA468', glow: '#5FE0A0' },
  { x: 92, y: 0.8, color: '#4C9BE0', glow: '#82C4FF' },
  { x: 118, y: 0.8, color: '#F2AE2E', glow: '#FFCB5C' },
  { x: 144, y: 2.2, color: '#E23C40', glow: '#FF6A62' },
  { x: 170, y: 2.2, color: '#4C9BE0', glow: '#82C4FF' },
  { x: 196, y: 0.8, color: '#2FA468', glow: '#5FE0A0' },
];
export const GARLAND_WIDTH = 210;
export const GARLAND_HEIGHT = 16;

/** A string of small lights, one tile of it; small enough for the free strip above a header's title. */
export const garland = (wire: string) =>
  svg(
    GARLAND_WIDTH,
    GARLAND_HEIGHT,
    `<path d="M0 0C20 3.4 85 3.4 105 0C125 3.4 190 3.4 210 0" fill="none" stroke="${wire}" stroke-width="1.3"/>
    ${LIGHTS.map(
      ({ x, y, color }) =>
        `<rect x="${x - 1.6}" y="${y}" width="3.2" height="3" rx="0.8" fill="${wire}"/>
        <path d="M${x - 2.5} ${y + 5}C${x - 2.5} ${y + 2.2} ${x + 2.5} ${y + 2.2} ${x + 2.5} ${
          y + 5
        }C${x + 2.5} ${y + 7.4} ${x + 1} ${y + 9} ${x} ${y + 9.4}C${x - 1} ${y + 9} ${x - 2.5} ${
          y + 7.4
        } ${x - 2.5} ${y + 5}Z" fill="${color}"/>
        <ellipse cx="${x - 0.8}" cy="${y + 4.8}" rx="0.7" ry="1.2" fill="#fff" opacity="0.75"/>`
    ).join('')}`,
    'preserveAspectRatio="none"'
  );

/** The shine around every second light of the string, from the first or the second on. */
export const garlandShine = (from: 0 | 1, strength: number) =>
  svg(
    GARLAND_WIDTH,
    GARLAND_HEIGHT,
    LIGHTS.map(({ x, y, glow }, index) =>
      index % 2 === from
        ? `<radialGradient id="g${index}"><stop offset="0" stop-color="${glow}" stop-opacity="${strength}"/><stop offset="1" stop-color="${glow}" stop-opacity="0"/></radialGradient><circle cx="${x}" cy="${
            y + 5.4
          }" r="8" fill="url(#g${index})"/>`
        : ''
    ).join(''),
    'preserveAspectRatio="none"'
  );

/** Snow blown together at the foot of the rail: behind the tree, and before it. */
export const driftBehind = (snow: string) =>
  svg(
    66,
    30,
    `<path d="M0 13C7 7.5 14 8.5 21 13C29 18 38 17.5 46 12.5C53 8 60 7.5 66 10.5V30H0Z" fill="${snow}"/>`,
    'preserveAspectRatio="none"'
  );
export const driftBefore = (snow: string, edge: string) =>
  svg(
    66,
    16,
    `<path d="M0 5C8 0.8 16 1.5 24 4.2C33 7.4 42 7 50 3.8C56 1.6 61 1.4 66 2.8V16H0Z" fill="${snow}"/>
    <path d="M0 5C8 0.8 16 1.5 24 4.2C33 7.4 42 7 50 3.8C56 1.6 61 1.4 66 2.8" fill="none" stroke="${edge}" stroke-width="0.8"/>`,
    'preserveAspectRatio="none"'
  );

const pine = (x: number, y: number, size: number, tree: string, snow: string) =>
  `<g transform="translate(${x} ${y}) scale(${size})">
    <rect x="-2" y="-6" width="4" height="8" fill="#5B4636"/>
    <path d="M0 -46L9 -30H4.5L14 -17H7L18 -4H-18L-7 -17H-14L-4.5 -30H-9Z" fill="${tree}"/>
    <path d="M0 -46L9 -30C6 -31.5 3.5 -28.5 0 -31C-3 -28.5 -6 -31.5 -9 -30Z" fill="${snow}"/>
    <path d="M14 -17C10 -19 7.5 -16.5 4.5 -18.5L7.5 -26ZM-14 -17C-10 -19 -7.5 -16.5 -4.5 -18.5L-7.5 -26Z" fill="${snow}"/>
  </g>`;

type Scene = {
  far: string;
  near: string;
  front: string;
  tree: string;
  farTree: string;
  snow: string;
  flake: string;
  wall: string;
  window: string;
};
const SCENE_WIDTH = 1200;
const SCENE_HEIGHT = 260;

/** Snowy hills with pines and a cabin whose windows are lit, for an empty page. */
export const scene = ({ far, near, front, tree, farTree, snow, flake, wall, window: lit }: Scene) =>
  svg(
    SCENE_WIDTH,
    SCENE_HEIGHT,
    `<defs><radialGradient id="l"><stop offset="0" stop-color="${lit}" stop-opacity="0.45"/><stop offset="1" stop-color="${lit}" stop-opacity="0"/></radialGradient></defs>
    <g fill="${flake}">${[
      [60, 40, 2.2],
      [150, 96, 1.6],
      [215, 22, 1.6],
      [300, 70, 2.4],
      [390, 34, 1.4],
      [455, 104, 1.8],
      [560, 56, 1.4],
      [655, 90, 2],
      [735, 28, 1.6],
      [820, 72, 1.4],
      [905, 34, 2.4],
      [980, 92, 1.6],
      [1060, 50, 2],
      [1140, 100, 1.6],
      [1175, 26, 1.4],
    ]
      .map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}"/>`)
      .join('')}</g>
    <path d="M0 176C130 126 260 132 400 166C540 200 660 150 800 138C950 126 1080 150 1200 178V260H0Z" fill="${far}"/>
    ${pine(250, 148, 0.72, farTree, snow)}${pine(284, 151, 0.95, farTree, snow)}${pine(
      320,
      156,
      0.66,
      farTree,
      snow
    )}${pine(905, 142, 0.8, farTree, snow)}${pine(940, 144, 1.02, farTree, snow)}
    <path d="M0 206C170 190 320 222 500 204C690 184 860 170 1010 192C1090 203 1150 200 1200 190V260H0Z" fill="${near}"/>
    <circle cx="795" cy="172" r="62" fill="url(#l)"/>
    <g>
      <rect x="766" y="154" width="58" height="34" fill="${wall}"/>
      <rect x="806" y="126" width="8" height="16" fill="${wall}"/>
      <path d="M758 157L795 130L832 157L826 160L795 138L764 160Z" fill="${snow}"/>
      <path d="M766 158L795 137L824 158Z" fill="${wall}"/>
      <path d="M804 126H816V123.5C813 121.5 807 121.5 804 123.5Z" fill="${snow}"/>
      <rect x="773" y="163" width="13" height="12" rx="1.5" fill="${lit}"/><path d="M779.5 163V175M773 169H786" stroke="${wall}" stroke-width="1.4"/>
      <rect x="804" y="163" width="13" height="12" rx="1.5" fill="${lit}"/><path d="M810.5 163V175M804 169H817" stroke="${wall}" stroke-width="1.4"/>
      <path d="M791 188V170C791 166.5 799 166.5 799 170V188Z" fill="${lit}" opacity="0.35"/>
    </g>
    ${pine(706, 194, 1.35, tree, snow)}${pine(740, 190, 0.95, tree, snow)}${pine(
      868,
      190,
      1.2,
      tree,
      snow
    )}${pine(128, 208, 1.35, tree, snow)}${pine(172, 210, 1, tree, snow)}${pine(
      1096,
      206,
      1.4,
      tree,
      snow
    )}
    <path d="M0 236C200 214 380 244 600 230C820 216 1000 236 1200 222V260H0Z" fill="${front}"/>`
  );
