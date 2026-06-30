import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

export const UrlPreview = style([
  DefaultReset,
  {
    position: 'relative',
    width: toRem(400),
    minHeight: toRem(102),
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    borderRadius: config.radii.R300,
    overflow: 'hidden',
  },
]);

// Defined after UrlPreview so it wins the min-height tie when both classes apply.
export const UrlPreviewCollapsed = style({
  minHeight: 'unset',
});

export const UrlPreviewCollapsedBar = style([
  DefaultReset,
  {
    padding: `${toRem(4)} ${toRem(8)}`,
  },
]);

// Small collapse (×) button anchored to the top-right corner of a preview card.
export const UrlPreviewClose = style([
  DefaultReset,
  {
    position: 'absolute',
    top: toRem(4),
    right: toRem(4),
    zIndex: 1,
  },
]);

export const ImageEmbedWrap = style([
  DefaultReset,
  {
    position: 'relative',
    display: 'inline-flex',
    maxWidth: '100%',
  },
]);

// The × overlay on a directly-embedded image link. Hover-only on devices that
// can hover (desktop): hidden until the image is hovered or the button focused.
// Touch/mobile devices can't hover, so it stays always-visible there.
export const ImageEmbedClose = style([
  DefaultReset,
  {
    position: 'absolute',
    top: toRem(4),
    right: toRem(4),
    zIndex: 1,
    opacity: 1,
    transition: 'opacity 120ms ease',
    '@media': {
      '(hover: hover)': {
        opacity: 0,
      },
    },
    selectors: {
      [`${ImageEmbedWrap}:hover &`]: { opacity: 1 },
      '&:hover': { opacity: 1 },
      '&:focus-visible': { opacity: 1 },
    },
  },
]);

export const UrlPreviewImg = style([
  DefaultReset,
  {
    maxWidth: toRem(100),
    maxHeight: toRem(100),
    objectFit: 'contain',
    objectPosition: 'center',
    flexShrink: 0,
    overflow: 'hidden',
  },
]);

export const ClickableUrlPreviewImg = style({
  cursor: 'pointer',
});

export const UrlPreviewContent = style([
  DefaultReset,
  {
    padding: config.space.S200,
  },
]);

export const UrlPreviewDescription = style([
  DefaultReset,
  {
    display: '-webkit-box',
    WebkitLineClamp: 6,
    WebkitBoxOrient: 'vertical',
    whiteSpace: 'pre-line',
    overflow: 'hidden',
  },
]);
