import { globalStyle, keyframes, style } from '@vanilla-extract/css';
import { DefaultReset, FocusOutline, color, config, toRem } from 'folds';

// Gate for the hover-revealed message toolbar: desktop viewport with a real
// (non-touch) pointer that supports hover, as the main one or beside a touch
// screen. The CSS reveal rules and the mount check in Message.tsx share this
// breakpoint.
export const MESSAGE_TOOLBAR_AUTO_REVEAL_QUERY =
  '(min-width: 751px) and (hover: hover) and (pointer: fine), (min-width: 751px) and (any-hover: hover) and (any-pointer: fine)';

export const MessageBase = style({
  position: 'relative',
  // Sideways movement is the app's (a swipe answers the message, or goes back
  // to the chat list); scrolling stays the browser's.
  touchAction: 'pan-y pinch-zoom',
  '@media': {
    // Touch devices only: native text selection on the bubble fights long-press
    // (you fall into a sticky selection mode that has to be dismissed before the
    // UI responds again). Suppress selection + the long-press callout so a press
    // reliably opens the message menu instead. Snippet copying moves to the
    // menu's "Select Text" item, which opens the body in a selectable box.
    // Links / usernames / avatars still take their taps — this only affects
    // text selection, not click/pointer handlers. Pointer-fine devices (desktop,
    // hybrids with a mouse) keep normal drag-to-select, and so does a trackpad
    // beside a touch screen, while it is what the user points with.
    '(hover: none) and (pointer: coarse)': {
      userSelect: 'none',
      WebkitUserSelect: 'none',
      WebkitTouchCallout: 'none',
      selectors: {
        ':root[data-pointer=mouse] &': {
          userSelect: 'text',
          WebkitUserSelect: 'text',
        },
      },
    },
  },
});
globalStyle(`${MessageBase} a`, {
  '@media': { '(hover: none) and (pointer: coarse)': { WebkitTouchCallout: 'none' } },
});
// Signal the first CSS hover even if layout changes under a stationary pointer
// and no pointerenter reaches React. The invisible pseudo-element lets the
// message's own highlight animation run independently.
export const MessageToolbarHover = keyframes({
  from: { opacity: 0 },
  to: { opacity: 0 },
});
export const MessageToolbarPending = style({
  '@media': {
    [MESSAGE_TOOLBAR_AUTO_REVEAL_QUERY]: {
      selectors: {
        '&:hover::after': {
          content: '""',
          position: 'absolute',
          pointerEvents: 'none',
          animation: `${MessageToolbarHover} 1ms`,
        },
      },
    },
  },
});

export const MessageOptionsBase = style([
  DefaultReset,
  {
    position: 'absolute',
    top: toRem(-30),
    right: 0,
    zIndex: 1,
    userSelect: 'none',
    WebkitUserSelect: 'none',
    // Mounted lazily (see Message.tsx's `everInteracted`) and then kept
    // mounted for the row's lifetime; from
    // then on CSS alone drives show/hide so an ordinary pointerenter/leave
    // costs no React re-render. `visibility` (not `display`) so hidden
    // buttons drop out of tab order/AT the same as when unmounted.
    visibility: 'hidden',
    pointerEvents: 'none',
    '@media': {
      [MESSAGE_TOOLBAR_AUTO_REVEAL_QUERY]: {
        selectors: {
          [`${MessageBase}:hover &`]: {
            visibility: 'visible',
            pointerEvents: 'auto',
          },
          // Clicking the focusable row must not pin its toolbar open.
          // Keep it revealed when tabbing into the row or any of its controls.
          [`${MessageBase}[data-keyboard-focus="true"] &`]: {
            visibility: 'visible',
            pointerEvents: 'auto',
          },
        },
      },
    },
  },
]);

// Forces the toolbar visible regardless of hover/focus. Its own "..." menu
// and emoji-board popouts are portaled outside this row (folds' PopOut), so
// moving the pointer onto them would otherwise drop `:hover` and hide the
// toolbar out from under an open menu; applied only while `menuAnchor` /
// `emojiBoardAnchor` is set, which is already a real (infrequent) re-render.
export const MessageOptionsBaseActive = style({
  visibility: 'visible',
  pointerEvents: 'auto',
});

export const MessageOptionsBar = style([
  DefaultReset,
  {
    padding: config.space.S100,
  },
]);

// Sender-id-on-hover text in the Modern layout header (next to the
// timestamp). Always rendered now instead of being gated on React hover
// state; shown only via the same CSS reveal rule as MessageOptionsBase so it
// never forces a Message re-render either. `display: none` (not
// `visibility`) so it takes no space in the flex row when hidden, matching
// the previous not-rendered-at-all behavior.
/** A name with the ID beside it: both give way, the ID first. */
export const SharedName = style({ minWidth: 0 });
export const NameBesideId = style({ flexShrink: 0, maxWidth: '60%' });

export const MessageHoverSenderId = style({
  display: 'none',
  alignItems: 'baseline',
  gap: config.space.S100,
  '@media': {
    [MESSAGE_TOOLBAR_AUTO_REVEAL_QUERY]: {
      selectors: {
        [`${MessageBase}:hover &`]: { display: 'inline-flex' },
        [`${MessageBase}[data-keyboard-focus="true"] &`]: {
          display: 'inline-flex',
        },
      },
    },
  },
});

export const MessageAvatar = style({
  cursor: 'pointer',
});

export const MessageQuickReaction = style({
  minWidth: toRem(32),
});

export const MessageInlineReaction = style({
  minWidth: toRem(24),
  height: toRem(24),
  padding: 0,
});

export const MessageMenuGroup = style({
  padding: config.space.S100,
});

export const MessageMenuItemText = style({
  flexGrow: 1,
});

export const MessageKeyForwarder = style({
  marginTop: config.space.S100,
  minWidth: 0,
});

export const MessageFailedToSend = style({
  color: color.Critical.Main,
  marginTop: config.space.S100,
});

/** A message Dirac is still trying to send by itself: not the error tone. */
export const MessageSending = style({
  color: color.Surface.OnContainer,
  opacity: config.opacity.P500,
  marginTop: config.space.S100,
});

export const MessageFailedToSendAction = style([
  DefaultReset,
  FocusOutline,
  {
    color: 'inherit',
    background: 'none',
    cursor: 'pointer',
    textDecoration: 'underline',
    borderRadius: config.radii.R300,
    // Bare ~30x16px text runs are far too small to tap safely, and `Delete` here
    // is irreversible. Pad the hit area out without adding any chrome — these
    // stay plain underlined text, just comfortably bigger than the glyphs.
    padding: `${config.space.S100} ${config.space.S200}`,
  },
]);

export const MessageUploading = style({
  marginTop: config.space.S100,
  maxWidth: toRem(400),
});

export const MessageUploadProgress = style({
  flexGrow: 1,
});

export const MessageFailedToSendActions = style({
  // Cancel the first action's own left padding so the row still reads as text
  // aligned with the message body above it.
  marginLeft: `calc(-1 * ${config.space.S200})`,
});

export const ReactionsContainer = style({
  selectors: {
    '&:empty': {
      display: 'none',
    },
  },
});
