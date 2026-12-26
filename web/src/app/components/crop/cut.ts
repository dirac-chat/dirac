import { BANNER_MAX } from '../../utils/media/avatarSource';

export const MAX_ZOOM = 4;

export type Size = { width: number; height: number };
/** What a picture is cut out for. */
export type Frame = {
  name: 'banner' | 'picture';
  /** Its width to its height. */
  shape: number;
  /** The widest that one is made, standing still and moving. */
  widest: number;
  widestMoving: number;
};
export const BANNER: Frame = {
  name: 'banner',
  shape: 3,
  widest: BANNER_MAX,
  // It moves on a slow phone too, and is sharp on a card.
  widestMoving: 900,
};
/**
 * The picture of a person, a room or a space. Those are uploaded 512 wide: a
 * still one is made smaller only then, so that it loses nothing twice.
 */
export const PICTURE: Frame = { name: 'picture', shape: 1, widest: 1024, widestMoving: 512 };
/** What of a picture is cut out: its middle, in parts of the picture, and how near. */
export type Cut = { x: number; y: number; zoom: number };
export type Rect = Size & { left: number; top: number };

export const START: Cut = { x: 0.5, y: 0.5, zoom: 1 };
/** Whether the frame holds what would show of the whole picture anyway: its middle. */
export const isWhole = ({ x, y, zoom }: Cut): boolean => x === 0.5 && y === 0.5 && zoom === 1;

const between = (low: number, value: number, high: number) => Math.min(high, Math.max(low, value));

const sizeOf = ({ shape }: Frame, { width, height }: Size, zoom: number): Size => {
  const wide = Math.min(width, height * shape) / zoom;
  return { width: wide, height: wide / shape };
};

/** The nearest cut that lies wholly within the picture. */
export const settled = (frame: Frame, picture: Size, cut: Cut): Cut => {
  const zoom = between(1, cut.zoom, MAX_ZOOM);
  const size = sizeOf(frame, picture, zoom);
  const halfX = size.width / picture.width / 2;
  const halfY = size.height / picture.height / 2;
  return { zoom, x: between(halfX, cut.x, 1 - halfX), y: between(halfY, cut.y, 1 - halfY) };
};

/** The cut in the picture's own pixels. */
export const rectOf = (frame: Frame, picture: Size, cut: Cut): Rect => {
  const { x, y, zoom } = settled(frame, picture, cut);
  const size = sizeOf(frame, picture, zoom);
  return {
    ...size,
    left: x * picture.width - size.width / 2,
    top: y * picture.height - size.height / 2,
  };
};

/** The cut after the picture was moved, in parts of the frame's width. */
export const moved = (frame: Frame, picture: Size, cut: Cut, right: number, down: number): Cut => {
  const { width } = rectOf(frame, picture, cut);
  return settled(frame, picture, {
    ...cut,
    x: cut.x - (right * width) / picture.width,
    y: cut.y - (down * width) / picture.height,
  });
};

/** The size of what is made of a cut: never larger than what was cut out. */
export const outputSize = ({ shape, widest }: Frame, { width }: Size): Size => {
  const wide = Math.max(shape, Math.min(widest, Math.round(width)));
  return { width: wide, height: Math.round(wide / shape) };
};

/** Whether a cut leaves nothing out. */
export const isAll = (frame: Frame, picture: Size, cut: Cut): boolean => {
  const { width, height } = rectOf(frame, picture, cut);
  return Math.round(width) === picture.width && Math.round(height) === picture.height;
};
