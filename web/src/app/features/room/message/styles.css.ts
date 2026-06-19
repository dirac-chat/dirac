import { style } from '@vanilla-extract/css';
import { DefaultReset, config, toRem } from 'folds';

export const MessageBase = style({
  position: 'relative',
  '@media': {
    // Touch devices only: native text selection on the bubble fights long-press
    // (you fall into a sticky selection mode that has to be dismissed before the
    // UI responds again). Suppress selection + the long-press callout so a press
    // reliably opens the message menu instead. Snippet copying moves to the
    // menu's "Select Text" item, which opens the body in a selectable box.
    // Links / usernames / avatars still take their taps — this only affects
    // text selection, not click/pointer handlers. Pointer-fine devices (desktop,
    // hybrids with a mouse) keep normal drag-to-select.
    '(hover: none) and (pointer: coarse)': {
      userSelect: 'none',
      WebkitUserSelect: 'none',
      WebkitTouchCallout: 'none',
    },
  },
});
export const MessageBaseBubbleCollapsed = style({
  paddingTop: 0,
});

export const MessageOptionsBase = style([
  DefaultReset,
  {
    position: 'absolute',
    top: toRem(-30),
    right: 0,
    zIndex: 1,
  },
]);
export const MessageOptionsBar = style([
  DefaultReset,
  {
    padding: config.space.S100,
  },
]);

export const BubbleAvatarBase = style({
  paddingTop: 0,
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

export const ReactionsContainer = style({
  selectors: {
    '&:empty': {
      display: 'none',
    },
  },
});

export const ReactionsTooltipText = style({
  wordBreak: 'break-word',
});
