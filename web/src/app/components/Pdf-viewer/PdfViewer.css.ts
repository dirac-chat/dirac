import { globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

export const PdfViewer = style([
  DefaultReset,
  {
    height: '100%',
  },
]);

export const PdfViewerHeader = style([
  DefaultReset,
  {
    paddingLeft: config.space.S200,
    paddingRight: config.space.S200,
    borderBottomWidth: config.borderWidth.B300,
    flexShrink: 0,
    gap: config.space.S200,
  },
]);

export const PdfViewerFooter = style([
  PdfViewerHeader,
  {
    borderBottomWidth: 0,
    borderTopWidth: config.borderWidth.B300,
  },
]);

export const PdfViewerContent = style([
  DefaultReset,
  {
    minHeight: 0,
    backgroundColor: color.Background.Container,
    color: color.Background.OnContainer,
    overflow: 'hidden',
  },
]);

/** The page, in the middle while it is smaller than the window and scrolled when larger. */
export const PdfViewerSheet = style([
  DefaultReset,
  {
    display: 'flex',
    width: 'fit-content',
    minWidth: '100%',
    minHeight: '100%',
    padding: config.space.S400,
  },
]);

globalStyle(`${PdfViewerSheet} > canvas`, {
  display: 'block',
  flexShrink: 0,
  margin: 'auto',
  boxShadow: config.shadow.E200,
});

export const PdfPageField = style({
  width: toRem(120),
});
