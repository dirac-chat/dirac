import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Window = style({ height: '100%' });

/** Some lines of reactions; the rest is scrolled to. */
export const Tabs = style({
  display: 'flex',
  flexWrap: 'wrap',
  flexShrink: 0,
  gap: config.space.S200,
  maxHeight: toRem(132),
  padding: config.space.S200,
  overflowY: 'auto',
  backgroundColor: color.Background.Container,
});

export const Head = style({
  paddingLeft: config.space.S400,
  paddingRight: config.space.S300,
  flexShrink: 0,
  gap: config.space.S200,
});

export const Panel = style({
  display: 'flex',
  flexDirection: 'column',
  flexGrow: 1,
  minHeight: 0,
});

export const Body = style({
  paddingLeft: config.space.S200,
  paddingBottom: config.space.S400,
});
