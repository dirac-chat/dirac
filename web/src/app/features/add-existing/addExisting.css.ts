import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Head = style({
  padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
});
export const Below = style({ flexGrow: 1, minHeight: 0 });
export const Content = style({
  padding: `0 0 ${config.space.S400} ${config.space.S300}`,
});

/** The field stays while the rows scroll away under it. */
export const Field = style({
  position: 'sticky',
  top: 0,
  zIndex: 1,
  padding: `${config.space.S300} 0 ${config.space.S200}`,
  marginBottom: config.space.S300,
  backgroundColor: color.Surface.Container,
});

export const Rows = style({ position: 'relative' });
export const Row = style({ position: 'absolute', left: 0, right: 0 });

export const Nothing = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  padding: `${config.space.S700} ${config.space.S400} ${config.space.S400}`,
  textAlign: 'center',
  overflowWrap: 'anywhere',
});

export const Bar = style({
  position: 'sticky',
  bottom: config.space.S400,
  zIndex: 1,
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  marginTop: toRem(24),
  padding: config.space.S200,
});
globalStyle(`${Bar} > button`, { flexShrink: 0 });
export const BarWords = style({
  flexGrow: 1,
  minWidth: 0,
  padding: `0 ${config.space.S200}`,
  overflowWrap: 'anywhere',
});
