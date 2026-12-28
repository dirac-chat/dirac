import { style } from '@vanilla-extract/css';
import { config } from 'folds';

export const Head = style({
  flexShrink: 0,
  justifyContent: 'space-between',
  padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
  borderBottomWidth: config.borderWidth.B300,
});

export const Name = style({ minWidth: 0 });

export const Content = style({
  padding: `${config.space.S400} ${config.space.S200} ${config.space.S700} ${config.space.S400}`,
});

export const Topic = style({
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  // Each paragraph begins at its own side.
  unicodeBidi: 'plaintext',
});
