import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

/** A newer version: the rail's own tile with a green glyph, as quiet as the tiles beside it. */
export const UpdateGlyph = style({
  color: color.Success.Main,
});

/** This version is going away or failed to load: the rail's amber tile, as for an unverified device. */
export const UpdateUrgentAvatar = style({
  selectors: {
    '&&': {
      backgroundColor: color.Warning.Container,
      borderColor: color.Warning.ContainerLine,
      color: color.Warning.Main,
    },
    '*:hover > &&': {
      backgroundColor: color.Warning.ContainerHover,
    },
  },
});

export const UpdateTooltipDetail = style({
  display: 'block',
  marginTop: toRem(2),
  fontWeight: config.fontWeight.W400,
  opacity: 0.8,
});
