import { style } from '@vanilla-extract/css';
import { DefaultReset, config, toRem } from 'folds';

/** A line over the text: what is answered, or edited. */
export const Bar = style([
  DefaultReset,
  {
    display: 'flex',
    alignItems: 'center',
    gap: config.space.S300,
    padding: `${config.space.S200} ${config.space.S300} 0`,
  },
]);
export const WaitsBar = style({ gap: config.space.S200 });
/** An icon with the words it belongs to. */
export const BarWords = style([
  DefaultReset,
  { display: 'flex', alignItems: 'center', gap: config.space.S200, minWidth: 0 },
]);

/** Whom and what the message answers. */
export const Answered = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
  },
]);

/** A drag goes through it to what is below. */
export const Untouchable = style({ pointerEvents: 'none' });
export const DropHint = style({ padding: toRem(60) });

/**
 * Where the board of emoji stands in the page, over the whole width of a
 * phone: beyond the box on both sides.
 */
export const InlineBoard = style([
  DefaultReset,
  {
    overflow: 'hidden',
    marginInline: `calc(-1 * ${config.space.S400})`,
    paddingInline: config.space.S400,
    transition: 'height 120ms ease-out',
  },
]);
