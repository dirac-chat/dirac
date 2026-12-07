import { style } from '@vanilla-extract/css';
import { color } from 'folds';

// The sign-in pages and the splash screen sit on the plain page color. (The
// name is kept from the dot pattern it once drew, so its users need no change.)
export const BackgroundDotPattern = style({
  backgroundColor: color.Background.Container,
});
