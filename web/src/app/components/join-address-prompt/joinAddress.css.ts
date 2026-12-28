import { style } from '@vanilla-extract/css';
import { config } from 'folds';

export const Head = style({ padding: `0 ${config.space.S200} 0 ${config.space.S400}` });

export const Body = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S400,
  padding: `0 ${config.space.S400} ${config.space.S400}`,
});
/** A page of its own on a phone: what a keyboard covers can be scrolled to. */
export const Under = style({
  flexGrow: 1,
  minHeight: 0,
  display: 'flex',
  flexDirection: 'column',
});
export const PageBody = style([Body, { paddingTop: config.space.S400 }]);

export const Examples = style({
  margin: 0,
  padding: `0 0 0 ${config.space.S400}`,
  listStyle: 'disc',
});
export const Example = style({ display: 'list-item' });
