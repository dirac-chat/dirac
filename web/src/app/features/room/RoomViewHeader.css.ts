import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

export const Row = style({
  display: 'flex',
  flexGrow: 1,
  minWidth: 0,
  alignItems: 'center',
  gap: config.space.S300,
});

/** A name at one end, and what closes it at the other. */
export const Apart = style([Row, { justifyContent: 'space-between' }]);

/** The picture and the name, which take all that the buttons leave. */
export const Start = style({
  display: 'flex',
  flex: '1 1 0',
  minWidth: 0,
  alignItems: 'center',
  gap: config.space.S300,
});

export const Buttons = style({ display: 'flex', flexShrink: 0, alignItems: 'center' });

export const Names = style({ minWidth: 0 });
export const End = style({ display: 'flex', flexShrink: 0, alignItems: 'center' });
export const Bar = style({
  flexShrink: 0,
  minHeight: toRem(40),
  display: 'grid',
  alignItems: 'center',
});

export const Topic = style({
  display: 'block',
  width: 'fit-content',
  maxWidth: '100%',
  padding: 0,
  border: 'none',
  background: 'none',
  color: 'inherit',
  textAlign: 'left',
  selectors: {
    '&:hover': { cursor: 'pointer', opacity: config.opacity.P500, textDecoration: 'underline' },
  },
});

export const NoPicture = style({ opacity: config.opacity.P400 });

export const Counted = style({ position: 'relative' });

/** A number over the icon, near the corner of its button. */
export const Count = style({ position: 'absolute', left: toRem(3), top: toRem(3) });

export const MenuGroup = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  padding: config.space.S100,
});

export const MenuWords = style({ flexGrow: 1 });
