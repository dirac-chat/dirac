import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

const { SurfaceVariant } = color;

/** A picture of a page is up to 100 high: the card has room for one before it comes. */
const ROOM_FOR_PICTURE = toRem(102);
export const CARD_WIDTH = toRem(400);

export const UrlPreview = style([
  DefaultReset,
  {
    position: 'relative',
    display: 'flex',
    flexShrink: 0,
    width: CARD_WIDTH,
    minHeight: ROOM_FOR_PICTURE,
    border: `${config.borderWidth.B300} solid ${SurfaceVariant.ContainerLine}`,
    borderRadius: config.radii.R300,
    overflow: 'hidden',
    color: SurfaceVariant.OnContainer,
    backgroundColor: SurfaceVariant.Container,
  },
]);

/** The place of a page's picture at the side of its card. */
export const PictureField = style({ position: 'relative', width: toRem(100), flexShrink: 0 });

/** A card with two buttons in its corner. */
export const UrlPreviewWithRehide = style({});

export const UrlPreviewContent = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    gap: config.space.S100,
    padding: config.space.S200,
    // Its lines stay clear of the button in the corner.
    paddingRight: config.space.S600,
    selectors: {
      [`${UrlPreviewWithRehide} &`]: { paddingRight: toRem(48) },
    },
  },
]);

export const UrlPreviewDescription = style([
  DefaultReset,
  {
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 6,
    overflow: 'hidden',
    whiteSpace: 'pre-line',
  },
]);

/** Folded away: a line with the address, and what unfolds it. */
export const UrlPreviewCollapsed = style({ minHeight: 0 });
export const UrlPreviewCollapsedBar = style([DefaultReset, { padding: `${toRem(4)} ${toRem(8)}` }]);

/** The place of a button in the upper corner, `from` so far from the side. */
const inCorner = (from: number) =>
  ({ position: 'absolute', top: toRem(4), right: toRem(from), zIndex: 1 } as const);

/** How the buttons in a corner come and go. */
const FADE = '120ms ease';

/** Faint, so that it does not take the eye from what the card says. */
const faintButton = style([
  DefaultReset,
  {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: toRem(18),
    height: toRem(18),
    borderRadius: config.radii.R300,
    color: 'inherit',
    cursor: 'pointer',
    opacity: 0.4,
    transition: `opacity ${FADE}, background-color ${FADE}`,
    selectors: {
      '&:is(:hover, :focus-visible)': {
        opacity: 1,
        backgroundColor: SurfaceVariant.ContainerHover,
      },
    },
  },
]);
export const UrlPreviewClose = style([faintButton, inCorner(4)]);
export const UrlPreviewRehide = style([faintButton, inCorner(26)]);

/** A picture that is all of its preview, with its buttons over it. */
export const ImageEmbedWrap = style([
  DefaultReset,
  { position: 'relative', display: 'inline-flex', maxWidth: '100%' },
]);

/** Shows with the pointer on the picture, and always where there is only touch. */
const embedButton = style([
  DefaultReset,
  {
    transition: `opacity ${FADE}`,
    '@media': {
      '(hover: hover)': {
        selectors: {
          [`:root:not([data-pointer=touch]) ${ImageEmbedWrap}:not(:hover) &:not(:focus-visible)`]: {
            opacity: 0,
          },
        },
      },
    },
  },
]);
export const ImageEmbedClose = style([embedButton, inCorner(4)]);
export const ImageEmbedRehide = style([embedButton, inCorner(40)]);

/** A covered card. Named by others: a press anywhere on it is its own. */
export const FilterGate = style([
  DefaultReset,
  {
    position: 'relative',
    maxWidth: '100%',
    borderRadius: config.radii.R400,
    overflow: 'hidden',
    cursor: 'pointer',
  },
]);
export const FilterGateContent = style([
  DefaultReset,
  { filter: 'blur(44px)', pointerEvents: 'none' },
]);
export const FilterGateOverlay = style([DefaultReset, { position: 'absolute', inset: 0 }]);
