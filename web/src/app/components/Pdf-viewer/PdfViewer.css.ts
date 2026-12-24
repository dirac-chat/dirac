import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config } from 'folds';

export const PdfViewer = style([DefaultReset, { height: '100%' }]);

const line = config.borderWidth.B300;

/** The bar above the pages, or below them, with a line on the side of these. */
export const Bar = style([
  DefaultReset,
  {
    flexShrink: 0,
    gap: config.space.S200,
    padding: `0 ${config.space.S200}`,
    borderWidth: `0 0 ${line}`,
    selectors: {
      'footer&': { borderWidth: `${line} 0 0` },
    },
  },
]);

const inBar = style([DefaultReset, { display: 'flex', alignItems: 'center', gap: 'inherit' }]);

/** The start of the bar, which gives way to the end. */
export const WhichFile = style([inBar, { flexGrow: 1, minWidth: 0 }]);
export const Tools = style([inBar, { flexShrink: 0 }]);

/** The page, in the middle while it is smaller than the window and scrolled when larger. */
export const Sheet = style([
  DefaultReset,
  {
    display: 'inline-block',
    margin: 'auto',
    backgroundColor: color.Surface.Container,
  },
]);

export const Damaged = style({
  margin: 'auto',
  padding: config.space.S700,
});

export const NotSaved = style({
  flexShrink: 0,
  padding: config.space.S200,
  color: color.Critical.Main,
});
