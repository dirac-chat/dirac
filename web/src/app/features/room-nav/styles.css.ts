import { style } from '@vanilla-extract/css';
import { config } from 'folds';

export const CategoryButton = style({
  flexGrow: 1,
});
export const CategoryButtonIcon = style({
  opacity: config.opacity.P400,
});

export const CallActivity = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  maxWidth: '100%',
  minWidth: 0,
  flexShrink: 1,
  overflow: 'hidden',
  whiteSpace: 'nowrap',
});

export const CallAvatarStack = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  minWidth: 0,
  flexShrink: 1,
  overflow: 'hidden',
  marginRight: config.space.S100,
});

export const CallCount = style({
  flexShrink: 0,
});
