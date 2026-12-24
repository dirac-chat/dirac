import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

/** The "+" itself: what it has instead of the browser's own ring is on its face. */
export const Plus = style({
  cursor: 'pointer',
  selectors: { '&:focus-visible': { outline: 'none' } },
});

export const PlusFace = style({
  selectors: {
    [`${Plus}:focus-visible > &`]: {
      outline: `${config.borderWidth.B600} solid ${color.Other.FocusRing}`,
    },
    // While its menu is open it answers the pointer as a surface of the page does.
    [`${Plus}[aria-expanded=true]:is(:hover, :focus-visible) > &&`]: {
      backgroundColor: color.Surface.ContainerHover,
    },
  },
});

/** One thing to add. What it is painted with comes from `ContainerColor`. */
export const Entry = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  padding: config.space.S300,
  textAlign: 'start',
  cursor: 'pointer',
});

export const Entries = style({ display: 'flex', flexDirection: 'column' });

export const Sheet = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S400,
  padding: `${config.space.S200} ${config.space.S300}`,
});

/** What is added to the account chosen, apart from Add Account, which adds to none. */
export const Card = style([
  Entries,
  {
    borderRadius: config.radii.R500,
    overflow: 'hidden',
    backgroundColor: color.SurfaceVariant.Container,
  },
]);

export const Choices = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
  padding: config.space.S300,
});

export const Pictures = style({ display: 'flex', flexWrap: 'wrap', gap: config.space.S300 });

export const Choice = style({
  flexShrink: 0,
  width: toRem(44),
  height: toRem(44),
  borderRadius: config.radii.R400,
  outlineOffset: toRem(2),
  opacity: 0.6,
  selectors: {
    '&[aria-checked=true]': {
      outline: `${config.borderWidth.B600} solid ${color.Primary.Main}`,
      opacity: 1,
    },
    '&[aria-checked=false]': { outline: 'none' },
  },
});

export const ChoicePicture = style({
  selectors: { '&&': { width: '100%', height: '100%' } },
});
