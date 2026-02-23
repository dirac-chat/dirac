import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const GroupRoot = style({
  marginTop: config.space.S200,
  maxWidth: '100%',
});

export const Tile = style({
  position: 'relative',
  width: toRem(104),
  height: toRem(104),
  borderRadius: config.radii.R300,
  overflow: 'hidden',
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  backgroundColor: color.SurfaceVariant.Container,
  flexShrink: 0,
});

export const TileButton = style({
  width: '100%',
  height: '100%',
  padding: 0,
  border: 0,
  background: 'transparent',
  cursor: 'pointer',
});

export const TileImg = style({
  width: '100%',
  height: '100%',
  objectFit: 'cover',
  display: 'block',
});

export const TileFallback = style({
  width: '100%',
  height: '100%',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
});

export const TileOptions = style({
  position: 'absolute',
  top: config.space.S100,
  right: config.space.S100,
  zIndex: 1,
});
