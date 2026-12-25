import { globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

/** The edge of the text beside another control, and beside nothing. */
const TEXT_EDGE = toRem(1);
const TEXT_ROOM = toRem(13);

/** The message box. The snow lies on its upper edge, which it finds by this class. */
export const Editor = style([
  DefaultReset,
  {
    overflow: 'hidden',
    borderRadius: config.radii.R400,
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
  },
]);

/** What stands beside the text, at its first line. */
export const Beside = style([DefaultReset, { padding: config.space.S200 }]);

/** Where the text is written. */
export const Field = style({
  paddingBlock: TEXT_ROOM,
  paddingInline: TEXT_EDGE,
  // The caret says that it has the focus.
  outline: 'none',
});
export const AtStart = style({ paddingInlineStart: TEXT_ROOM });
export const AtEnd = style({ paddingInlineEnd: TEXT_ROOM });

export const Placeholder = style([
  DefaultReset,
  {
    // Part of it, for Slate makes the field at least as high as this is.
    paddingBlockStart: TEXT_ROOM,
    paddingInline: TEXT_EDGE,
    insetInline: TEXT_EDGE,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
]);
globalStyle(`${AtStart} ${Placeholder}`, { insetInlineStart: TEXT_ROOM });
globalStyle(`${AtEnd} ${Placeholder}`, { insetInlineEnd: TEXT_ROOM });

/** Where the formatting toolbar scrolls. */
export const ToolbarFrame = style({ paddingInline: toRem(1) });
/** The formatting toolbar. */
export const Toolbar = style({
  // In a narrow window the buttons are wider than it and scroll under the
  // finger: this then ends within them.
  padding: config.space.S100,
});
export const Separator = style({ flexShrink: 0, height: toRem(12) });
export const MarkdownButton = style({
  marginInlineStart: 'auto',
  paddingInlineEnd: config.space.S100,
});

/** The name of a button and its keys, over it. */
export const ButtonTip = style({ padding: config.space.S300 });
export const HeadingMenu = style({ padding: config.space.S100 });
