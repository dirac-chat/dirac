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

/** Words that are only measured, in the letters of the line they are put in. */
export const LinkLineProbe = style({
  position: 'absolute',
  visibility: 'hidden',
  whiteSpace: 'pre',
});

// A card is as wide as its words need. The line asks for the room of all of
// its words, also while it shows them cut.
export const LinkLine = style({
  selectors: {
    '&::before': {
      content: 'attr(data-whole)',
      display: 'block',
      height: 0,
      overflow: 'hidden',
      visibility: 'hidden',
    },
  },
});

// What a page calls its site, before the address.
export const LinkLineName = style({
  display: 'inline-block',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  verticalAlign: 'bottom',
});

// Small, subtle collapse (×) button anchored to the top-right corner of a
// preview card. Deliberately understated — a faint icon with no resting
// background — so it doesn't compete with the card content. The card content
// reserves right padding (see UrlPreviewContent) so this never overlaps text.
export const UrlPreviewClose = style([
  DefaultReset,
  {
    position: 'absolute',
    top: toRem(4),
    right: toRem(4),
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: toRem(18),
    height: toRem(18),
    padding: 0,
    border: 'none',
    borderRadius: config.radii.R300,
    backgroundColor: 'transparent',
    color: color.SurfaceVariant.OnContainer,
    opacity: 0.4,
    cursor: 'pointer',
    transition: 'opacity 120ms ease, background-color 120ms ease',
    selectors: {
      '&:hover': {
        opacity: 1,
        backgroundColor: color.SurfaceVariant.ContainerHover,
      },
      '&:focus-visible': {
        opacity: 1,
        backgroundColor: color.SurfaceVariant.ContainerHover,
      },
    },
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

// Per-user media filter gate: the whole preview card renders blurred behind a
// click-to-reveal overlay when the link's sender is filtered. overflow:hidden
// keeps the blur bleed inside the card's rounded outline.
export const FilterGate = style([
  DefaultReset,
  {
    position: 'relative',
    maxWidth: '100%',
    overflow: 'hidden',
    borderRadius: config.radii.R400,
    cursor: 'pointer',
  },
]);

export const FilterGateContent = style([
  DefaultReset,
  {
    filter: 'blur(44px)',
    pointerEvents: 'none',
  },
]);

export const FilterGateOverlay = style([
  DefaultReset,
  {
    position: 'absolute',
    inset: 0,
  },
]);

// The × overlay on a directly-embedded image link. Hover-only on devices that
// can hover (desktop): hidden until the image is hovered or the button focused.
// Touch/mobile devices can't hover, so it stays always-visible there.
// Re-hide control sitting left of the × (same look, shifted one slot).
export const UrlPreviewRehide = style([UrlPreviewClose, { right: toRem(26) }]);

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
        selectors: {
          ':where(:root:not([data-pointer=touch])) &': { opacity: 0 },
        },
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

// Set on the card root while the Re-hide button sits beside the ×, so the
// content reserves clearance for both corner buttons.
export const UrlPreviewWithRehide = style({});

export const UrlPreviewContent = style([
  DefaultReset,
  {
    padding: config.space.S200,
    // Reserve top-right clearance for the absolute collapse (×) button so it
    // never overlaps the link text / title (both single-line truncated).
    paddingRight: config.space.S600,
    selectors: {
      [`${UrlPreviewWithRehide} &`]: {
        paddingRight: toRem(48),
      },
    },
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

export const ImageEmbedRehide = style([ImageEmbedClose, { right: toRem(40) }]);
