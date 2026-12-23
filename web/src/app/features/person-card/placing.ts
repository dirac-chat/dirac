import type { Side } from '../../state/personCard';

type Box = { x: number; y: number; width: number; height: number };
type Size = { width: number; height: number };
export type Corner = { left: number; top: number };

/** How far the card stays from the edges of the window, and from what was pressed. */
export const MARGIN = 10;

const clamp = (value: number, most: number) => Math.max(MARGIN, Math.min(value, most));

/** The card moved back into the window, its top first where it is too high for it. */
export const within = ({ left, top }: Corner, card: Size, window: Size): Corner => ({
  left: clamp(left, window.width - MARGIN - card.width),
  top: clamp(top, window.height - MARGIN - card.height),
});

/** Where the card is, and whether it stands on its lower edge or hangs from its upper one. */
export type Placed = Corner & { stands: boolean };

/**
 * Where the card opens: on the side asked for of what was pressed, else on
 * one that has room, and always within the window.
 */
export const placeBeside = (pressed: Box, side: Side, card: Size, window: Size): Placed => {
  const at: Record<Side, Corner> = {
    Top: { left: pressed.x, top: pressed.y - MARGIN - card.height },
    Bottom: { left: pressed.x, top: pressed.y + pressed.height + MARGIN },
    Left: { left: pressed.x - MARGIN - card.width, top: pressed.y },
    Right: { left: pressed.x + pressed.width + MARGIN, top: pressed.y },
  };
  const room: Record<Side, boolean> = {
    Top: at.Top.top >= MARGIN,
    Bottom: at.Bottom.top + card.height + MARGIN <= window.height,
    Left: at.Left.left >= MARGIN,
    Right: at.Right.left + card.width + MARGIN <= window.width,
  };
  const chosen =
    ([side, 'Right', 'Bottom', 'Left', 'Top'] as const).find((one) => room[one]) ?? side;
  return { ...within(at[chosen], card, window), stands: chosen === 'Top' };
};

/**
 * Where the card goes when its height changes. What a banner adds goes up,
 * so that nothing below it moves under the pointer. Of what else comes by
 * itself, a card that stands above what was pressed grows up as well, and
 * one that hangs beside it down. After the user's own act its top stays.
 */
export const afterResize = (
  placed: Placed,
  grown: { by: number; ofBanner: number },
  card: Size,
  window: Size,
  byUser: boolean
): Placed => {
  const up = placed.stands && !byUser ? grown.by : grown.ofBanner;
  return {
    ...within({ left: placed.left, top: placed.top - up }, card, window),
    stands: placed.stands,
  };
};
