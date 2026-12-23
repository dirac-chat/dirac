import { style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { DefaultReset, color, config, toRem } from 'folds';

export const Attachment = recipe({
  base: [
    DefaultReset,
    {
      maxWidth: '100%',
      borderRadius: config.radii.R400,
      overflow: 'hidden',
      backgroundColor: color.SurfaceVariant.Container,
      color: color.SurfaceVariant.OnContainer,
    },
  ],
  variants: {
    outlined: {
      true: {
        border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
      },
    },
    /** A sticker stands on the page itself. */
    bare: {
      true: {
        backgroundColor: 'transparent',
      },
    },
  },
});

export const AttachmentHeader = style({
  padding: `${config.space.S200} ${config.space.S200} ${config.space.S200} ${config.space.S300}`,
});

export const AttachmentBody = style({
  padding: `0 ${config.space.S300} ${config.space.S300}`,
});

/** The card of a sound or another file. */
export const AttachmentCard = style({
  width: toRem(400),
});
