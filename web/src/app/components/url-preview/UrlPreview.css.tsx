import { globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, FocusOutline, color, config, toRem } from 'folds';

/** A picture of a page is up to 100 high: the card has room for one before it comes. */
const CARD_HEIGHT = toRem(102);

export const UrlPreview = style([
  DefaultReset,
  {
    position: 'relative',
    display: 'flex',
    flexShrink: 0,
    width: 'fit-content',
    minWidth: toRem(240),
    maxWidth: `min(100%, ${toRem(400)})`,
    minHeight: CARD_HEIGHT,
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    borderRadius: config.radii.R400,
    overflow: 'hidden',
  },
]);

export const UrlPreviewContent = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    padding: config.space.S200,
  },
]);
// The first line stays clear of the button in the corner.
globalStyle(`${UrlPreviewContent} > :first-child`, {
  paddingRight: config.space.S500,
});

export const UrlPreviewDescription = style([
  DefaultReset,
  {
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 2,
    maxHeight: toRem(54),
    overflow: 'hidden',
    overflowWrap: 'anywhere',
  },
]);

/** Folded away: a line with the address, and what unfolds it. */
export const UrlPreviewCollapsed = style({
  minHeight: 0,
  padding: `${config.space.S100} ${config.space.S100} ${config.space.S100} ${config.space.S300}`,
});
export const UrlPreviewCollapsedBar = style({
  width: '100%',
  minWidth: 0,
});

const cornerButton = style([
  DefaultReset,
  FocusOutline,
  {
    position: 'absolute',
    top: config.space.S100,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: toRem(24),
    height: toRem(24),
    borderRadius: config.radii.R300,
    backgroundColor: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
    opacity: config.opacity.P300,
    selectors: {
      '&:hover, &:focus-visible': {
        backgroundColor: color.SurfaceVariant.ContainerHover,
        opacity: 1,
      },
    },
  },
]);
export const UrlPreviewClose = style([cornerButton, { right: config.space.S100 }]);
export const UrlPreviewRehide = style([cornerButton, { right: toRem(32) }]);

/** A card with two buttons in its corner. */
export const UrlPreviewWithRehide = style({});
globalStyle(`${UrlPreviewWithRehide} > ${UrlPreviewContent} > :first-child`, {
  paddingRight: toRem(48),
});

/** A picture that is all of its preview, with its buttons over it. */
export const ImageEmbedWrap = style({
  position: 'relative',
  width: 'fit-content',
  maxWidth: '100%',
  flexShrink: 0,
});
const embedButton = style({
  position: 'absolute',
  top: config.space.S200,
  zIndex: 1,
  opacity: 0,
  selectors: {
    [`${ImageEmbedWrap}:hover &, ${ImageEmbedWrap}:focus-within &`]: { opacity: 1 },
  },
  '@media': {
    '(hover: none)': { opacity: 1 },
  },
});
export const ImageEmbedClose = style([embedButton, { right: config.space.S200 }]);
export const ImageEmbedRehide = style([embedButton, { right: toRem(48) }]);

/** A covered card. Named by others: a press anywhere on it is its own. */
export const FilterGate = style({
  position: 'relative',
  width: 'fit-content',
  maxWidth: '100%',
  flexShrink: 0,
  borderRadius: config.radii.R400,
  overflow: 'hidden',
  cursor: 'pointer',
});
export const FilterGateContent = style({
  filter: 'blur(44px)',
  pointerEvents: 'none',
  userSelect: 'none',
});
export const FilterGateOverlay = style({
  position: 'absolute',
  inset: 0,
});
