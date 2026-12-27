import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';
import { shownHeight } from '../../styles/shownHeight';

/** The space between the board and what is below it. */
const LIFT = config.space.S200;
/** The space between two cards. */
const GAP = config.space.S200;
/** How high the messages are, as the room says. */
const messages = (missing: string) => `var(--room-timeline-height, ${missing})`;

/** Takes no room above the message box: the board stands on it, over the messages. */
export const Place = style([DefaultReset, { position: 'relative' }]);

export const Board = style([
  DefaultReset,
  {
    position: 'absolute',
    insetInlineEnd: 0,
    bottom: LIFT,
    zIndex: config.zIndex.Max,
    display: 'flex',
    flexDirection: 'column',
    width: toRem(400),
    maxWidth: '100%',
    // Much of a high window, but never over the name of the room.
    maxHeight: `min(max(${toRem(450)}, calc(${messages('0px')} * 0.6)), max(${toRem(
      160
    )}, calc(${messages(shownHeight(100))} - ${toRem(8)})))`,
    overflow: 'hidden',
    backgroundColor: color.Surface.Container,
    color: color.Surface.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
    borderRadius: config.radii.R400,
    boxShadow: config.shadow.E200,
  },
]);

export const Cards = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    gap: GAP,
    padding: `${config.space.S200} 0 ${config.space.S200} ${config.space.S200}`,
  },
]);

export const Foot = style({
  gap: config.space.S100,
  padding: `0 ${config.space.S200} 0 0`,
});
/** As high as the foot, so that it is easily met. */
export const FootToggle = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  flexGrow: 1,
  height: '100%',
  marginInlineEnd: config.space.S100,
  padding: `0 ${config.space.S200}`,
  cursor: 'pointer',
});

export const Card = style([
  DefaultReset,
  {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: config.space.S200,
    padding: config.space.S300,
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    borderRadius: config.radii.R300,
    selectors: {
      '&[data-dragging="true"]': { opacity: config.opacity.P300 },
      // Where the card that is dragged will stand: in the middle of the gap.
      '&[data-drop-edge]::after': {
        content: '""',
        position: 'absolute',
        insetInline: 0,
        height: toRem(2),
        borderRadius: config.radii.R300,
        backgroundColor: color.Primary.Main,
      },
      '&[data-drop-edge="top"]::after': { top: `calc(${GAP} / -2 - ${toRem(1)})` },
      '&[data-drop-edge="bottom"]::after': { bottom: `calc(${GAP} / -2 - ${toRem(1)})` },
    },
  },
]);

export const Head = style([
  DefaultReset,
  { display: 'flex', alignItems: 'center', gap: config.space.S200 },
]);
export const Name = style({ flexGrow: 1 });
export const Number = style([
  DefaultReset,
  {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    minWidth: toRem(20),
    height: toRem(20),
    padding: `0 ${config.space.S100}`,
    borderRadius: config.radii.Pill,
    backgroundColor: color.Secondary.Main,
    color: color.Secondary.OnMain,
    fontVariantNumeric: 'tabular-nums',
  },
]);
/** A finger scrolls the board: there the buttons beside it move a file. */
export const Handle = style({
  cursor: 'grab',
  selectors: { '&:active': { cursor: 'grabbing' } },
  '@media': { '(hover: none), (pointer: coarse)': { display: 'none' } },
});

/** As high before the picture is there as with it. */
export const Picture = style([
  DefaultReset,
  {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    height: toRem(152),
    overflow: 'hidden',
    borderRadius: config.radii.R300,
    backgroundColor: 'black',
    color: 'white',
  },
]);
export const Drawn = style([
  DefaultReset,
  { display: 'block', width: '100%', height: '100%', objectFit: 'contain' },
]);
/** What stands in the middle instead of a picture. */
export const Sign = style({ display: 'flex' });
export const Covered = style({ filter: 'blur(44px)' });
export const PlaySign = style([
  DefaultReset,
  {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    filter: 'drop-shadow(0 0 3px rgba(0, 0, 0, 0.6))',
    pointerEvents: 'none',
  },
]);
export const Cover = style({
  position: 'absolute',
  insetInlineEnd: toRem(4),
  bottom: toRem(4),
});

export const Line = style([
  DefaultReset,
  { display: 'flex', alignItems: 'center', gap: config.space.S200 },
]);
export const TooLarge = style({
  gap: config.space.S300,
  padding: `0 ${config.space.S100}`,
  color: color.Critical.Main,
});
