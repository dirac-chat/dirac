import { style } from '@vanilla-extract/css';
import { color } from 'folds';

/** What the splash screen stands on: the plain color of the app, without a pattern. */
export const BackgroundDotPattern = style({
  backgroundColor: color.Background.Container,
});
