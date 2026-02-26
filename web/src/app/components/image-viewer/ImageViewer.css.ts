import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config } from 'folds';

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

export const ImageViewerContent = style([
  DefaultReset,
  {
    position: 'relative',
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
  },
]);

export const ImageViewerNavArea = style([
  DefaultReset,
  {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: '16%',
    minWidth: '56px',
    border: 'none',
    padding: 0,
    margin: 0,
    background: 'transparent',
    color: 'inherit',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    zIndex: 1,
    opacity: 0.72,
  },
  {
    selectors: {
      '&:hover:not(:disabled)': {
        opacity: 1,
        backgroundColor: color.Background.ContainerHover,
      },
      '&:disabled': {
        opacity: 0.22,
        cursor: 'default',
      },
    },
  },
]);

export const ImageViewerNavAreaLeft = style({
  left: 0,
});

export const ImageViewerNavAreaRight = style({
  right: 0,
});
