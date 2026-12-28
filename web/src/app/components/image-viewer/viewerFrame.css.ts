import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

// `WebkitUserDrag` is non-standard and absent from csstype; spread to bypass the
// object-literal excess-property check while still emitting the declaration.
const noWebkitUserDrag = { WebkitUserDrag: 'none' } as const;

export const ImageViewer = style([
  DefaultReset,
  {
    height: '100%',
  },
]);

export const ImageViewerHeader = style([
  DefaultReset,
  {
    paddingLeft: config.space.S200,
    paddingRight: config.space.S200,
    borderBottomWidth: config.borderWidth.B300,
    flexShrink: 0,
    gap: config.space.S200,
  },
]);

export const ImageViewerHeaderCompact = style([
  DefaultReset,
  {
    paddingLeft: config.space.S200,
    paddingRight: config.space.S200,
    gap: config.space.S200,
    // One row while the buttons fit, else the zoom controls take a row of
    // their own (ImageViewerZoomControls): on a narrow phone at a large Page
    // Zoom the row is too short for all of them.
    flexWrap: 'wrap',
    height: 'auto',
    minHeight: toRem(54),
    containerType: 'inline-size',
  },
]);

// About the width the compact row needs (seven buttons, their gaps and the
// padding: 19.25rem); narrower, the zoom controls move to a row below.
export const ImageViewerZoomControls = style({
  '@container': {
    '(max-width: 20rem)': {
      order: 1,
      flexBasis: '100%',
      justifyContent: 'center',
      paddingBottom: config.space.S200,
    },
  },
});

export const ImageViewerContent = style([
  DefaultReset,
  {
    display: 'flex',
    flexGrow: 1,
    minHeight: 0,
    backgroundColor: color.Background.Container,
    color: color.Background.OnContainer,
    overflow: 'hidden',
  },
]);

export const ImageViewerImg = style([
  DefaultReset,
  {
    objectFit: 'contain',
    width: 'auto',
    height: 'auto',
    maxWidth: '100%',
    maxHeight: '100%',
    backgroundColor: color.Surface.Container,
    transition: 'transform 100ms linear',
    userSelect: 'none',
    WebkitUserSelect: 'none',
    ...noWebkitUserDrag,
  },
]);
