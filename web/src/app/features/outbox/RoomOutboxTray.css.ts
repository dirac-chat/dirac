import { style } from '@vanilla-extract/css';
import { DefaultReset, FocusOutline, color, config, toRem } from 'folds';
import { shownHeight } from '../../styles/shownHeight';

export const OutboxTray = style({
  display: 'flex',
  flexDirection: 'column',
  maxHeight: shownHeight(40),
  padding: `${config.space.S200} ${config.space.S300} 0`,
});

// `minHeight: 0` so the scroller can actually shrink below its content inside
// the flex column — without it the tray just grows past its max height.
export const OutboxTrayScroll = style({
  flexGrow: 1,
  minHeight: 0,
});

export const OutboxTrayContent = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  width: '100%',
});

export const OutboxCard = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
  padding: config.space.S200,
  borderRadius: config.radii.R300,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  // In flight, not delivered: the card sits directly under the newest messages,
  // so it is dimmed and desaturated to make sure it can never be read as one.
  opacity: 0.72,
  filter: 'saturate(0.7)',
});

// A failure — or a restored entry waiting on the user — needs to be read and
// acted on, so it drops the "not real yet" treatment instead of asking the user
// to squint at it.
export const OutboxCardFailed = style({
  opacity: 1,
  filter: 'none',
});

// On a narrow phone the words and the button go below the pictures.
export const OutboxCardRow = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S200,
});

export const OutboxThumbs = style({
  display: 'flex',
  gap: config.space.S100,
  flexShrink: 0,
});

export const OutboxThumb = style({
  width: toRem(40),
  height: toRem(40),
  objectFit: 'cover',
  flexShrink: 0,
  borderRadius: config.radii.R300,
  backgroundColor: color.SurfaceVariant.ContainerActive,
});

export const OutboxThumbFile = style([
  OutboxThumb,
  {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
]);

export const OutboxSpoilerThumb = style({
  filter: 'blur(8px)',
});

export const OutboxWords = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  flexGrow: 1,
  flexBasis: toRem(160),
  minWidth: 0,
});

export const OutboxCaption = style({
  flexGrow: 1,
  minWidth: 0,
});

export const OutboxStatus = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  flexWrap: 'wrap',
});

export const OutboxFailedStatus = style({
  color: color.Critical.Main,
});

// As many lines as the reason takes: the homeserver words it, at any length.
export const OutboxFailureText = style({
  minWidth: 0,
  overflowWrap: 'anywhere',
});

export const OutboxActions = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S400,
  // Cancel the first action's own left padding so the row still reads as text
  // aligned with the status message before it.
  marginLeft: `calc(-1 * ${config.space.S200})`,
});

export const OutboxAction = style([
  DefaultReset,
  FocusOutline,
  {
    color: 'inherit',
    background: 'none',
    cursor: 'pointer',
    textDecoration: 'underline',
    borderRadius: config.radii.R300,
    // Bare text runs are far too small to tap safely, and `Remove` throws the
    // message away. Pad the hit area out without adding any chrome.
    padding: `${config.space.S100} ${config.space.S200}`,
    selectors: {
      // `aria-disabled`, not `disabled` (see the Retry button): the element is
      // still focusable and clickable, so it has to *look* unavailable on its
      // own — the handler is what actually refuses.
      '&[aria-disabled="true"]': {
        opacity: 0.5,
        cursor: 'not-allowed',
      },
    },
  },
]);
