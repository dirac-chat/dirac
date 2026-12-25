import { globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, FocusOutline, color, config, toRem } from 'folds';

const EDGE = config.space.S100;
const ABOVE = toRem(2);
const WIDEST = toRem(150);

export const Chip = style([
  DefaultReset,
  FocusOutline,
  {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    gap: config.space.S200,
    height: toRem(26),
    padding: `${ABOVE} ${config.space.S200} ${ABOVE} ${EDGE}`,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    borderRadius: config.radii.R300,
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    lineHeight: 1,
    cursor: 'pointer',
    // A finger that rests on it opens the list, and selects nothing.
    userSelect: 'none',
    WebkitTouchCallout: 'none',
    selectors: {
      '&:hover, &:focus-visible': { backgroundColor: color.SurfaceVariant.ContainerHover },
      '&:active': { backgroundColor: color.SurfaceVariant.ContainerActive },
      '&[aria-pressed=true]': {
        backgroundColor: color.Primary.Container,
        borderColor: color.Primary.ContainerLine,
      },
      '&[aria-pressed=true]:hover, &[aria-pressed=true]:focus-visible': {
        backgroundColor: color.Primary.ContainerHover,
      },
      '&[aria-pressed=true]:active': { backgroundColor: color.Primary.ContainerActive },
      '&[aria-selected=true]': {
        border: `${config.borderWidth.B400} solid ${color.Secondary.Main}`,
      },
      '&[aria-disabled=true]': { cursor: 'not-allowed' },
    },
    '@media': {
      '(pointer: coarse)': {
        '::after': { content: '', position: 'absolute', inset: toRem(-5) },
      },
    },
  },
]);

export const What = style({ lineHeight: config.lineHeight.T300, maxWidth: WIDEST, minWidth: 0 });

export const Nothing = style({ fontStyle: 'italic' });

export const Picture = style({ display: 'inline-flex', alignItems: 'center' });

globalStyle(`${Picture} img`, {
  width: 'auto',
  height: '1em',
  maxWidth: WIDEST,
  objectFit: 'contain',
});

/** Words end here and their number begins: from edge to edge of the button. */
export const Between = style({
  alignSelf: 'stretch',
  flexShrink: 0,
  borderLeft: `${config.borderWidth.B300} solid`,
  borderColor: 'inherit',
  margin: `calc(-1 * ${ABOVE}) 0`,
});
