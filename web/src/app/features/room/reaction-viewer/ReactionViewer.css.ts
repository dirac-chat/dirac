import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

export const ReactionViewer = style([
  DefaultReset,
  {
    height: '100%',
  },
]);

// Horizontal wrapping tabber across the top. Capped to a few rows; the inner
// Scroll takes over if a message has an unusually large number of reactions.
export const Tabber = style({
  backgroundColor: color.Background.Container,
  color: color.Background.OnContainer,
  maxHeight: toRem(132),
});
export const TabberContent = style({
  padding: config.space.S200,
});

export const Header = style({
  paddingLeft: config.space.S400,
  paddingRight: config.space.S300,

  flexShrink: 0,
  gap: config.space.S200,
});

export const Content = style({
  paddingLeft: config.space.S200,
  paddingBottom: config.space.S400,
});
