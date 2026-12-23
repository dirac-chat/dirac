import { BANNER_MAX } from '../../utils/media/avatarSource';

/** Width to height of a banner. */
export const BANNER_SHAPE = 3;
export const MAX_ZOOM = 4;

export type Size = { width: number; height: number };
/** What of a picture is cut out: its middle, in parts of the picture, and how near. */
export type Cut = { x: number; y: number; zoom: number };
export type Rect = Size & { left: number; top: number };

export const START: Cut = { x: 0.5, y: 0.5, zoom: 1 };
/** Whether the frame holds what a banner shows of the whole picture anyway: its middle. */
export const isWhole = ({ x, y, zoom }: Cut): boolean => x === 0.5 && y === 0.5 && zoom === 1;

const between = (low: number, value: number, high: number) => Math.min(high, Math.max(low, value));

const sizeOf = ({ width, height }: Size, zoom: number): Size => {
  const wide = Math.min(width, height * BANNER_SHAPE) / zoom;
  return { width: wide, height: wide / BANNER_SHAPE };
};

/** The nearest cut that lies wholly within the picture. */
export const settled = (picture: Size, cut: Cut): Cut => {
  const zoom = between(1, cut.zoom, MAX_ZOOM);
  const size = sizeOf(picture, zoom);
  const halfX = size.width / picture.width / 2;
  const halfY = size.height / picture.height / 2;
  return { zoom, x: between(halfX, cut.x, 1 - halfX), y: between(halfY, cut.y, 1 - halfY) };
};

/** The cut in the picture's own pixels. */
export const rectOf = (picture: Size, cut: Cut): Rect => {
  const { x, y, zoom } = settled(picture, cut);
  const size = sizeOf(picture, zoom);
  return {
    ...size,
    left: x * picture.width - size.width / 2,
    top: y * picture.height - size.height / 2,
  };
};

/** The cut after the picture was moved, in parts of the frame's width. */
export const moved = (picture: Size, cut: Cut, right: number, down: number): Cut => {
  const { width } = rectOf(picture, cut);
  return settled(picture, {
    ...cut,
    x: cut.x - (right * width) / picture.width,
    y: cut.y - (down * width) / picture.height,
  });
};

/** The size of the banner made of a cut: never larger than what was cut out. */
export const outputSize = ({ width }: Size): Size => {
  const wide = Math.max(BANNER_SHAPE, Math.min(BANNER_MAX, Math.round(width)));
  return { width: wide, height: Math.round(wide / BANNER_SHAPE) };
};
