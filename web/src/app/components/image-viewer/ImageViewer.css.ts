import { globalStyle, style } from '@vanilla-extract/css';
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

export const ImageViewerMain = style([
  DefaultReset,
  {
    position: 'relative',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: 'hidden',
    touchAction: 'none',
  },
]);

export const ImageViewerMetaPanel = style([
  DefaultReset,
  {
    flexShrink: 0,
    width: 'min(360px, 38%)',
    minWidth: '240px',
    maxWidth: '48%',
    minHeight: 0,
    borderLeft: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    backgroundColor: color.SurfaceVariant.Container,
  },
]);

export const ImageViewerMetaPanelScroll = style([
  DefaultReset,
  {
    height: '100%',
    overflowY: 'auto',
    overflowX: 'hidden',
    scrollbarWidth: 'thin',
    scrollbarColor: `${color.SurfaceVariant.ContainerLine} ${color.SurfaceVariant.Container}`,
  },
]);

globalStyle(`${ImageViewerMetaPanelScroll}::-webkit-scrollbar`, {
  width: '10px',
});

globalStyle(`${ImageViewerMetaPanelScroll}::-webkit-scrollbar-track`, {
  background: color.SurfaceVariant.Container,
  borderRadius: config.radii.R300,
});

globalStyle(`${ImageViewerMetaPanelScroll}::-webkit-scrollbar-thumb`, {
  background: color.SurfaceVariant.ContainerLine,
  borderRadius: config.radii.R300,
});

globalStyle(`${ImageViewerMetaPanelScroll}`, {
  '@media': {
    '(max-width: 750px), (hover: none), (pointer: coarse)': {
      scrollbarWidth: 'none',
    },
  },
});

globalStyle(`${ImageViewerMetaPanelScroll}::-webkit-scrollbar`, {
  '@media': {
    '(max-width: 750px), (hover: none), (pointer: coarse)': {
      display: 'none',
    },
  },
});

export const ImageViewerMetaPanelInner = style([
  DefaultReset,
  {
    padding: `${config.space.S300} ${config.space.S300} ${config.space.S200}`,
  },
]);

export const ImageViewerMetaList = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    gap: config.space.S200,
  },
]);

export const ImageViewerMetaListItem = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    gap: config.space.S100,
    paddingBottom: config.space.S100,
    borderBottom: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  },
]);

export const ImageViewerMetaLabel = style([
  DefaultReset,
  {
    color: color.SurfaceVariant.OnContainer,
    fontWeight: config.fontWeight.W500,
  },
]);

export const ImageViewerMetaLabelRow = style([
  DefaultReset,
  {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: config.space.S100,
    minWidth: 0,
  },
]);

export const ImageViewerMetaCopyButton = style([
  DefaultReset,
  {
    flexShrink: 0,
    transition: 'opacity 120ms ease',
    selectors: {
      [`${ImageViewerMetaListItem}:focus-within &`]: {
        opacity: 1,
        pointerEvents: 'auto',
      },
      [`${ImageViewerMetaListItem}:hover &`]: {
        opacity: 1,
        pointerEvents: 'auto',
      },
    },
    '@media': {
      '(hover: hover)': {
        selectors: {
          ':where(:root:not([data-pointer=touch])) &': { opacity: 0, pointerEvents: 'none' },
        },
      },
    },
  },
]);

export const ImageViewerMetaCopyButtonSuccess = style([
  DefaultReset,
  {
    color: color.Success.Main,
  },
]);

export const ImageViewerMetaValue = style([
  DefaultReset,
  {
    color: color.Surface.OnContainer,
    wordBreak: 'break-word',
    whiteSpace: 'pre-wrap',
    lineHeight: 1.35,
  },
]);

export const ImageViewerMetaInlineContainer = style([
  DefaultReset,
  {
    display: 'inline',
  },
]);

export const ImageViewerMetaInlineCode = style([
  DefaultReset,
  {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: '0.85em',
    backgroundColor: color.SurfaceVariant.Container,
    borderRadius: config.radii.R300,
    padding: `0 ${config.space.S100}`,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  },
]);

export const ImageViewerMetaCodeBlock = style([
  DefaultReset,
  {
    display: 'block',
    marginTop: config.space.S100,
    marginBottom: config.space.S100,
    borderRadius: config.radii.R300,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    backgroundColor: color.Surface.Container,
    overflowX: 'auto',
  },
]);

export const ImageViewerMetaCodeBlockLang = style([
  DefaultReset,
  {
    display: 'block',
    padding: `${config.space.S100} ${config.space.S100}`,
    borderBottom: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    fontSize: '0.7rem',
    textTransform: 'uppercase',
    color: color.SurfaceVariant.OnContainer,
    letterSpacing: '0.02em',
  },
]);

export const ImageViewerMetaCodeBlockCode = style([
  DefaultReset,
  {
    display: 'block',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: '0.8rem',
    whiteSpace: 'pre',
    color: color.Surface.OnContainer,
    padding: config.space.S100,
  },
]);

export const ImageViewerMetaExpandButton = style([
  DefaultReset,
  {
    border: 'none',
    background: 'transparent',
    color: color.Primary.Main,
    padding: 0,
    cursor: 'pointer',
    fontSize: '0.75rem',
    fontWeight: config.fontWeight.W500,
    textAlign: 'left',
    width: 'fit-content',
  },
  {
    selectors: {
      '&:hover': {
        textDecoration: 'underline',
      },
      '&:focus-visible': {
        outline: `${config.borderWidth.B300} solid ${color.Primary.Main}`,
        outlineOffset: '1px',
        borderRadius: config.radii.R300,
      },
    },
  },
]);

export const ImageViewerGallery = style([
  DefaultReset,
  {
    flexShrink: 0,
    borderTop: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    backgroundColor: color.SurfaceVariant.Container,
    padding: `${config.space.S200} ${config.space.S200} ${config.space.S100}`,
  },
]);

export const ImageViewerGalleryScroll = style([
  DefaultReset,
  {
    width: '100%',
    overflowX: 'auto',
    overflowY: 'hidden',
    scrollbarWidth: 'thin',
    scrollbarColor: `${color.SurfaceVariant.ContainerLine} ${color.SurfaceVariant.Container}`,
  },
]);

globalStyle(`${ImageViewerGalleryScroll}::-webkit-scrollbar`, {
  height: '10px',
});

globalStyle(`${ImageViewerGalleryScroll}::-webkit-scrollbar-track`, {
  background: color.SurfaceVariant.Container,
  borderRadius: config.radii.R300,
});

globalStyle(`${ImageViewerGalleryScroll}::-webkit-scrollbar-thumb`, {
  background: color.SurfaceVariant.ContainerLine,
  borderRadius: config.radii.R300,
});

globalStyle(`${ImageViewerGalleryScroll}`, {
  '@media': {
    '(max-width: 750px), (hover: none), (pointer: coarse)': {
      scrollbarWidth: 'none',
    },
  },
});

globalStyle(`${ImageViewerGalleryScroll}::-webkit-scrollbar`, {
  '@media': {
    '(max-width: 750px), (hover: none), (pointer: coarse)': {
      display: 'none',
    },
  },
});

export const ImageViewerGalleryTrack = style([
  DefaultReset,
  {
    position: 'relative',
    minWidth: '100%',
    marginBottom: config.space.S100,
  },
]);

export const ImageViewerGalleryItem = style([
  DefaultReset,
  {
    position: 'absolute',
    left: 0,
    top: 0,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    borderRadius: config.radii.R300,
    overflow: 'hidden',
    backgroundColor: color.Surface.Container,
    padding: 0,
    cursor: 'pointer',
  },
  {
    selectors: {
      '&:hover': {
        borderColor: color.Primary.Main,
      },
      '&:focus-visible': {
        outline: `${config.borderWidth.B300} solid ${color.Primary.Main}`,
        outlineOffset: 0,
      },
    },
  },
]);

export const ImageViewerGalleryItemActive = style({
  borderColor: color.Primary.Main,
  boxShadow: `0 0 0 ${config.borderWidth.B300} ${color.Primary.Main}`,
});

export const ImageViewerGalleryThumbImage = style([
  DefaultReset,
  {
    width: '100%',
    height: '100%',
    objectFit: 'cover',
    display: 'block',
    userSelect: 'none',
    WebkitUserSelect: 'none',
    ...noWebkitUserDrag,
  },
]);

export const ImageViewerGalleryThumbFallback = style([
  DefaultReset,
  {
    width: '100%',
    height: '100%',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: color.SurfaceVariant.OnContainer,
    backgroundColor: color.SurfaceVariant.Container,
    fontSize: '0.75rem',
    textAlign: 'center',
    padding: config.space.S100,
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

// Spoiler gating: a not-yet-revealed spoilered image (or thumbnail) is blurred
// until the viewer-session reveal. Matches the timeline's 44px blur.
export const ImageViewerImgSpoiler = style({
  filter: 'blur(44px)',
});

export const ImageViewerGalleryThumbSpoiler = style({
  filter: 'blur(16px)',
});

export const ImageViewerSpoilerOverlay = style([
  DefaultReset,
  {
    position: 'absolute',
    inset: 0,
    zIndex: 2,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    pointerEvents: 'none',
  },
]);

export const ImageViewerNavIcon = style([
  DefaultReset,
  {
    opacity: 0,
    transform: 'scale(0.9)',
    transition: 'opacity 120ms ease, transform 120ms ease',
    color: color.Background.OnContainer,
    filter: 'drop-shadow(0 2px 8px rgba(0, 0, 0, 0.55))',
    pointerEvents: 'none',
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
    overflow: 'hidden',
  },
  {
    selectors: {
      '&::before': {
        content: '',
        position: 'absolute',
        inset: 0,
        opacity: 0,
        transition: 'opacity 140ms ease',
        pointerEvents: 'none',
      },
      '&:not(:disabled):hover::before, &:not(:disabled):focus-visible::before': {
        opacity: 1,
      },
      '&:disabled': {
        cursor: 'default',
      },
      '&:focus-visible': {
        outline: 'none',
      },
    },
  },
]);

globalStyle(
  `${ImageViewerNavArea}:not(:disabled):hover .${ImageViewerNavIcon}, ${ImageViewerNavArea}:not(:disabled):focus-visible .${ImageViewerNavIcon}`,
  {
    opacity: 1,
    transform: 'scale(1)',
  }
);

export const ImageViewerNavAreaDisabledHover = style({});

globalStyle(`${ImageViewerNavAreaDisabledHover}::before`, {
  opacity: 1,
});

globalStyle(`${ImageViewerNavAreaDisabledHover} .${ImageViewerNavIcon}`, {
  opacity: 0.55,
  transform: 'scale(1)',
  color: color.SurfaceVariant.OnContainer,
});

export const ImageViewerNavAreaBusyHold = style({});

globalStyle(`${ImageViewerNavAreaBusyHold}::before`, {
  opacity: 1,
});

globalStyle(`${ImageViewerNavAreaBusyHold} .${ImageViewerNavIcon}`, {
  opacity: 1,
  transform: 'scale(1)',
  color: color.Background.OnContainer,
});

export const ImageViewerNavAreaLeft = style([
  {
    left: 0,
  },
  {
    selectors: {
      '&::before': {
        background: 'linear-gradient(90deg, rgba(0, 0, 0, 0.6) 0%, rgba(0, 0, 0, 0) 100%)',
      },
    },
  },
]);

export const ImageViewerNavAreaRight = style([
  {
    right: 0,
  },
  {
    selectors: {
      '&::before': {
        background: 'linear-gradient(270deg, rgba(0, 0, 0, 0.6) 0%, rgba(0, 0, 0, 0) 100%)',
      },
    },
  },
]);
