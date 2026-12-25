import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Head = style({
  padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
  borderBottomWidth: config.borderWidth.B300,
});

export const Picker = style({
  display: 'flex',
  gap: config.space.S200,
  padding: config.space.S200,
});

/** A heading, and its choices in a box that scrolls. */
export const Column = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  maxHeight: toRem(250),
});
export const Heading = style({ padding: config.space.S200, flexShrink: 0 });
export const Sunken = style({
  display: 'flex',
  flexDirection: 'column',
  flexGrow: 1,
  minHeight: 0,
  overflow: 'hidden',
  color: color.Background.OnContainer,
  backgroundColor: color.Background.Container,
  border: `${config.borderWidth.B300} solid ${color.Background.ContainerLine}`,
  borderRadius: config.radii.R300,
});
// As high as its choices, or as the room there is.
export const Scroller = style({ minHeight: 0 });
globalStyle(`${Sunken} > ${Scroller}`, { height: 'auto' });
export const Choices = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  padding: `${config.space.S200} 0 ${config.space.S200} ${config.space.S200}`,
});
