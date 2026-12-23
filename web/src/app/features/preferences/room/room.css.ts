import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

export const Topic = style({
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  opacity: 0.86,
});

/** An address being typed: what stands before and after it is given. */
export const Address = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S200,
});

/** What narrows a list down, over it. */
export const Tools = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S200,
  paddingTop: toRem(20),
});
export const Find = style({ flex: `1 1 ${toRem(200)}`, minWidth: 0 });

export const RoleIcon = style({
  width: toRem(20),
  height: toRem(20),
  flexShrink: 0,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
});
