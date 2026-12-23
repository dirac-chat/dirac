// The Christmas theme's drawings, as SVG text for backgrounds of its styles.

const image = (svg: string) => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
const svg = (width: number, height: number, inside: string, more = '') =>
  image(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" ${more}>${inside}</svg>`
  );

// --- Santa hats, in units of the picture that wears one: it is 0 to 100 in
// both directions.

const RED = '#D8343C';
const FOLD = '#B3242F';
const FUR = '#FFFFFF';
const SHADE = '#DDE4EA';
/** The band: straight with round ends, and a cool shade along its lower edge. */
const band = (left: number, right: number, top: number, height: number) =>
  `<rect x="${left}" y="${top}" width="${right - left}" height="${height}" rx="${
    height / 2
  }" fill="${SHADE}"/><rect x="${left}" y="${top}" width="${right - left}" height="${
    height * 0.78
  }" rx="${height * 0.39}" fill="${FUR}"/>`;
const ball = (x: number, y: number) =>
  `<circle cx="${x}" cy="${y}" r="10" fill="${SHADE}"/><circle cx="${x - 0.8}" cy="${
    y - 1.2
  }" r="8.6" fill="${FUR}"/>`;

type Hat = {
  /** What it takes of the space in and around the picture, its shadow too. */
  box: { left: number; top: number; width: number; height: number };
  turn: string;
  cap: string;
  fold: string;
  fur: string;
};
const HATS = {
  /** On the top edge, askew; the tip hangs beside the band. */
  A: {
    box: { left: -2, top: -57, width: 110, height: 78 },
    turn: 'rotate(-8 50 0)',
    cap: 'M10 0C15 -20 26 -44 48 -52C72 -60 93 -38 100 -8C96 -4 90 -3 86 -5C85 -9 84 -12 83 -14L82 0Z',
    fold: 'M48 -52C72 -60 93 -38 100 -8C96 -4 90 -3 86 -5C82 -22 74 -33 60 -36C62 -43 57 -50 48 -52Z',
    fur: band(2, 88, -9, 19) + ball(94, -1),
  },
  /** Over the whole top edge; the tip hangs down the right side. */
  B: {
    box: { left: -10, top: -54, width: 131, height: 84 },
    turn: 'rotate(-4 50 0)',
    cap: 'M3 0C8 -18 22 -42 46 -49C76 -57 101 -34 110 0C111 5 112 9 112 13C108 17 102 17 98 14C97 9 96 4 94 0Z',
    fold: 'M46 -49C76 -57 101 -34 110 0C111 5 112 9 112 13C108 17 102 17 98 14C94 -8 82 -26 60 -31C62 -39 56 -47 46 -49Z',
    fur: band(-7, 101, -8, 20) + ball(106, 18),
  },
  /** Over the left corner; the tip falls outside. */
  C: {
    box: { left: -29, top: -48, width: 120, height: 88 },
    turn: 'rotate(-20 40 6)',
    cap: 'M80 2C75 -18 62 -42 38 -49C8 -57 -16 -34 -24 -2C-20 2 -14 2 -10 0L-6 2Z',
    fold: 'M38 -49C8 -57 -16 -34 -24 -2C-20 2 -14 2 -10 0C-6 -18 4 -29 24 -33C22 -40 28 -47 38 -49Z',
    fur: band(-14, 90, -6, 20) + ball(-18, 4),
  },
} satisfies Record<string, Hat>;

/** The hat that is worn. */
const WORN: Hat = HATS.B;

export const HAT_BOX = WORN.box;
/** Its soft shadow is a few faint copies: a filter would slow scrolling. */
export const HAT = (() => {
  const { box, turn, cap, fold, fur } = WORN;
  const shadow = [1, 3, 5]
    .map(
      (blur) =>
        `<g transform="translate(0 1.6)" fill="#000" stroke="#000" stroke-width="${blur}" stroke-linejoin="round" opacity="0.1"><path d="${cap}"/>${fur.replace(
          / fill="[^"]*"/g,
          ''
        )}</g>`
    )
    .join('');
  return image(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box.left} ${box.top} ${box.width} ${box.height}" width="${box.width}" height="${box.height}"><g transform="${turn}">${shadow}<path d="${cap}" fill="${RED}"/><path d="${fold}" fill="${FOLD}"/>${fur}</g></svg>`
  );
})();

// The bulbs end 9 px below the edge: the letters of a name with a topic under
// it begin at 12.
const LIGHTS = [
  { x: 14, y: 0.6, color: '#E23C40', glow: '#FF6A62' },
  { x: 40, y: 1.7, color: '#F2AE2E', glow: '#FFCB5C' },
  { x: 66, y: 1.7, color: '#2FA468', glow: '#5FE0A0' },
  { x: 92, y: 0.6, color: '#4C9BE0', glow: '#82C4FF' },
  { x: 118, y: 0.6, color: '#F2AE2E', glow: '#FFCB5C' },
  { x: 144, y: 1.7, color: '#E23C40', glow: '#FF6A62' },
  { x: 170, y: 1.7, color: '#4C9BE0', glow: '#82C4FF' },
  { x: 196, y: 0.6, color: '#2FA468', glow: '#5FE0A0' },
];
export const GARLAND_WIDTH = 210;
export const GARLAND_HEIGHT = 12;

/** A string of small lights, one tile of it. */
export const garland = (wire: string) =>
  svg(
    GARLAND_WIDTH,
    GARLAND_HEIGHT,
    `<path d="M0 0C20 2.6 85 2.6 105 0C125 2.6 190 2.6 210 0" fill="none" stroke="${wire}" stroke-width="1.1"/>
    ${LIGHTS.map(
      ({ x, y, color }) =>
        `<g transform="translate(${x} ${y}) scale(0.76)">
          <rect x="-1.6" width="3.2" height="3" rx="0.8" fill="${wire}"/>
          <path d="M-2.5 5C-2.5 2.2 2.5 2.2 2.5 5C2.5 7.4 1 9 0 9.4C-1 9 -2.5 7.4 -2.5 5Z" fill="${color}"/>
        </g>`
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
            y + 4.1
          }" r="6" fill="url(#g${index})"/>`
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
export const driftBefore = (snow: string) =>
  svg(
    66,
    16,
    `<path d="M0 5C8 0.8 16 1.5 24 4.2C33 7.4 42 7 50 3.8C56 1.6 61 1.4 66 2.8V16H0Z" fill="${snow}"/>`,
    'preserveAspectRatio="none"'
  );

/** Two tiers, the upper one white with snow. */
const pine = (x: number, y: number, size: number, tree: string, snow: string) =>
  `<g transform="translate(${x} ${y}) scale(${size})">
    <rect x="-2" y="-6" width="4" height="8" fill="#7A5542"/>
    <path d="M-1.8 -32Q0 -34.6 1.8 -32L15.4 -9Q17.2 -5 13.4 -5H-13.4Q-17.2 -5 -15.4 -9Z" fill="${tree}"/>
    <path d="M-1.8 -45Q0 -47.6 1.8 -45L11.6 -25.4Q13 -21.8 9.6 -21.8H-9.6Q-13 -21.8 -11.6 -25.4Z" fill="${snow}"/>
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
      <rect x="773" y="163" width="13" height="12" rx="1.5" fill="${lit}"/>
      <rect x="804" y="163" width="13" height="12" rx="1.5" fill="${lit}"/>
      <path d="M791 188V170C791 166.5 799 166.5 799 170V188Z" fill="${snow}" opacity="0.35"/>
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
