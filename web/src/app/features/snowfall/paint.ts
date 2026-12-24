import { FAR, Fall, MIDDLE, NEAR } from './fall';
import { Box } from './panels';
import { Powder } from './powder';

/** The sizes crystals are drawn at beforehand, in pixels from the middle to a tip. */
const CRYSTALS = [4, 5.2, 6.4];
/** A round flake's picture has this radius, in pixels of the picture. */
const ROUND = 14;

type Look = {
  /** Round flakes, from the middle outward: how far, and the color there. */
  middle: [number, string][];
  far: [number, string][];
  near: [number, string][];
  crystal: string;
  /** How much each depth covers what is behind it. */
  strength: [far: number, middle: number, near: number];
};
/**
 * What is left behind words of the large soft flakes in front, for words to
 * stay as easy to read. Of the others nothing is: a round one could pass for
 * a dot or an accent.
 */
const SOFT_BEHIND_WORDS = 0.3;
/** What is seen less than this is not drawn. */
const LEAST_SEEN = 0.02;

const DARK: Look = {
  middle: [
    [0, 'rgba(255,255,255,1)'],
    [0.5, 'rgba(243,249,253,0.96)'],
    [0.78, 'rgba(222,236,246,0.5)'],
    [1, 'rgba(214,230,242,0)'],
  ],
  far: [
    [0, 'rgba(214,229,240,1)'],
    [0.45, 'rgba(206,223,236,0.75)'],
    [1, 'rgba(200,218,232,0)'],
  ],
  near: [
    [0, 'rgba(226,239,248,0.92)'],
    [0.25, 'rgba(222,236,247,0.7)'],
    [0.5, 'rgba(218,233,245,0.34)'],
    [0.75, 'rgba(212,229,242,0.09)'],
    [1, 'rgba(206,224,238,0)'],
  ],
  crystal: 'rgba(240,248,253,0.96)',
  strength: [0.52, 0.9, 0.17],
};

// White snow on white pages is seen by its shade.
const LIGHT: Look = {
  middle: [
    [0, 'rgba(140,182,208,1)'],
    [0.5, 'rgba(146,187,212,0.96)'],
    [0.78, 'rgba(156,194,216,0.5)'],
    [1, 'rgba(166,201,221,0)'],
  ],
  far: [
    [0, 'rgba(172,203,222,1)'],
    [0.45, 'rgba(176,206,224,0.75)'],
    [1, 'rgba(182,210,227,0)'],
  ],
  near: [
    [0, 'rgba(150,188,212,0.92)'],
    [0.25, 'rgba(151,189,213,0.7)'],
    [0.5, 'rgba(153,190,214,0.34)'],
    [0.75, 'rgba(155,191,215,0.09)'],
    [1, 'rgba(156,192,215,0)'],
  ],
  crystal: 'rgba(98,157,193,0.98)',
  strength: [0.78, 0.95, 0.22],
};

/** One drawing that holds a picture of each kind of flake, for this screen. */
export class Flakes {
  private readonly sheet: HTMLCanvasElement;

  private readonly look: Look;

  readonly scale: number;

  /** Where the crystals begin on the sheet, and how large each one's field is. */
  private readonly fields: { x: number; side: number }[] = [];

  private readonly nearSide: number;

  constructor(light: boolean, scale: number) {
    this.look = light ? LIGHT : DARK;
    this.scale = scale;
    const sheet = document.createElement('canvas');
    this.sheet = sheet;
    this.nearSide = Math.ceil(42 * scale);
    let x = ROUND * 4 + 4;
    CRYSTALS.forEach((size) => {
      const side = Math.ceil((size + 1.4) * 2 * scale);
      this.fields.push({ x, side });
      x += side + 1;
    });
    sheet.width = x + this.nearSide;
    sheet.height = Math.max(ROUND * 2, this.nearSide, ...this.fields.map(({ side }) => side));
    const ctx = sheet.getContext('2d');
    if (!ctx) return;
    const round = (left: number, radius: number, colors: [number, string][]) => {
      const shine = ctx.createRadialGradient(
        left + radius,
        radius,
        0,
        left + radius,
        radius,
        radius
      );
      colors.forEach(([at, color]) => shine.addColorStop(at, color));
      ctx.fillStyle = shine;
      ctx.fillRect(left, 0, radius * 2, radius * 2);
    };
    round(0, ROUND, this.look.far);
    round(ROUND * 2 + 2, ROUND, this.look.middle);
    round(x, this.nearSide / 2, this.look.near);
    ctx.strokeStyle = this.look.crystal;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    this.fields.forEach(({ x: left, side }, index) => {
      ctx.save();
      ctx.translate(left + side / 2, side / 2);
      const tip = CRYSTALS[index] * scale;
      ctx.lineWidth = (0.55 + 0.09 * CRYSTALS[index]) * scale;
      for (let arm = 0; arm < 6; arm += 1) {
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, -tip);
        ctx.moveTo(-tip * 0.24, -tip * 0.82);
        ctx.lineTo(0, -tip * 0.58);
        ctx.lineTo(tip * 0.24, -tip * 0.82);
        ctx.stroke();
        ctx.rotate(Math.PI / 3);
      }
      ctx.restore();
    });
  }

  /** Draws the snow as it is seen in this part of the window. */
  draw(
    ctx: CanvasRenderingContext2D,
    { left, top, right, bottom }: Box,
    fall: Fall,
    powder: Powder,
    strength: number
  ) {
    const { sheet, look, scale } = this;
    const width = right - left;
    const height = bottom - top;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    const round = (from: number, x: number, y: number, radius: number) =>
      ctx.drawImage(
        sheet,
        from,
        0,
        ROUND * 2,
        ROUND * 2,
        (x - radius) * scale,
        (y - radius) * scale,
        radius * 2 * scale,
        radius * 2 * scale
      );
    for (let index = 0; index < fall.count; index += 1) {
      const size = fall.size[index];
      const x = fall.x[index] - left;
      const y = fall.y[index] - top;
      const reach = size * 1.5 + 2;
      const depth = fall.depth[index];
      const least = depth === NEAR ? SOFT_BEHIND_WORDS : 0;
      const seen = least + (1 - least) * fall.shown[index];
      const inside = x > -reach && y > -reach && x < width + reach && y < height + reach;
      if (inside && seen > LEAST_SEEN) {
        ctx.globalAlpha = strength * look.strength[depth] * seen;
        if (depth === FAR) round(0, x, y, size * 1.45);
        else if (depth === MIDDLE && !fall.crystal[index]) round(ROUND * 2 + 2, x, y, size * 1.35);
        else if (depth === MIDDLE) {
          const kind = Math.min(CRYSTALS.length - 1, Math.max(0, Math.round((size - 4) / 1.2)));
          const field = this.fields[kind];
          // It tumbles as it turns: seen from the side it is narrow.
          const turn = fall.angle[index];
          const tilt = 0.55 + 0.45 * Math.abs(Math.cos(turn * 0.8 + size));
          const cos = Math.cos(turn);
          const sin = Math.sin(turn);
          ctx.setTransform(cos, sin, -sin * tilt, cos * tilt, x * scale, y * scale);
          ctx.drawImage(
            sheet,
            field.x,
            0,
            field.side,
            field.side,
            -field.side / 2,
            -field.side / 2,
            field.side,
            field.side
          );
          ctx.setTransform(1, 0, 0, 1, 0, 0);
        } else {
          const field = this.nearSide;
          ctx.drawImage(
            sheet,
            sheet.width - field,
            0,
            field,
            field,
            (x - size) * scale,
            (y - size) * scale,
            size * 2 * scale,
            size * 2 * scale
          );
        }
      }
    }
    for (let index = 0; index < powder.count; index += 1) {
      const x = powder.x[index] - left;
      const y = powder.y[index] - top;
      const inside = x > -4 && y > -4 && x < width + 4 && y < height + 4;
      if (inside && powder.shown[index] > LEAST_SEEN) {
        ctx.globalAlpha = strength * look.strength[MIDDLE] * powder.shown[index];
        round(ROUND * 2 + 2, x, y, 0.7 + Math.sqrt(powder.size[index]) * 0.52);
      }
    }
    ctx.globalAlpha = 1;
  }
}
