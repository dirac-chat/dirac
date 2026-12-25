import { style } from '@vanilla-extract/css';
import { config } from 'folds';

export const Window = style({ height: '100%' });

export const Head = style({
  paddingLeft: config.space.S400,
  paddingRight: config.space.S300,
  flexShrink: 0,
});

export const Body = style({
  paddingLeft: config.space.S200,
  paddingBottom: config.space.S400,
});

export const Said = style({ padding: config.space.S200 });
