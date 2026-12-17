import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const SplashScreen = style({
  minHeight: '100%',
  padding: config.space.S400,
  backgroundColor: color.Background.Container,
  color: color.Background.OnContainer,
});

export const SplashScreenName = style({
  fontSize: toRem(28),
  lineHeight: toRem(34),
  letterSpacing: '-0.01em',
});
