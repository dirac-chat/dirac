import { style } from '@vanilla-extract/css';
import { DefaultReset, config, toRem } from 'folds';

/** What is free within the card. The inbox sets its own. */
export const Card = style({ padding: config.space.S400 });
export const NarrowCard = style({ padding: config.space.S300 });

/** The picture, and everything else beside it. */
export const Result = style([
  DefaultReset,
  {
    display: 'grid',
    gridTemplateColumns: `${toRem(36)} minmax(0, 1fr)`,
    columnGap: config.space.S300,
    alignItems: 'start',
  },
]);

/** A little below the first line, as beside a message in a room. */
export const Picture = style({
  marginTop: config.space.S100,
  transition: 'transform 150ms',
  ':hover': { transform: `translateY(${toRem(-2)})` },
});

export const FirstLine = style([
  DefaultReset,
  { display: 'flex', alignItems: 'center', gap: config.space.S300 },
]);

/** Who wrote it and when, on one line of writing. */
export const WhoAndWhen = style([
  DefaultReset,
  {
    display: 'flex',
    alignItems: 'baseline',
    flex: '1 1 0',
    minWidth: 0,
    columnGap: config.space.S200,
  },
]);
/** With an ID among them, what has no room goes on below. */
export const Wraps = style({ flexWrap: 'wrap' });

export const Name = style({ minWidth: 0, maxWidth: '100%', fontWeight: 550 });

export const Open = style([DefaultReset, { display: 'flex', flexShrink: 0 }]);
