// How formatted text looks: in messages, and in the message box while it is
// written. What applies to a whole message, such as the direction of its
// lines, is in `components/message/layout/layout.css.ts`.

import { ComplexStyleRule, globalStyle, style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { color, config, darkTheme, lightTheme, toRem } from 'folds';
import { diracColor } from '../../colors.css';

/** Pictures in a text are no larger than this, in pixels. */
export const IMG_MAX_WIDTH = 296;
export const IMG_MAX_HEIGHT = 640;

/** A cell of a table is as wide as its words, up to this. */
const CELL_MAX_WIDTH = 320;
/** As many lines of a folded code block are in view as a short one has, with their padding. */
const FOLDED_CODE_HEIGHT = 14 * 22 + 16;

const line = `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`;
const blockMargin = `${config.space.S200} 0`;

/** A row of a few letters on a ground of its own. */
const pill: ComplexStyleRule = {
  color: color.SurfaceVariant.OnContainer,
  borderRadius: config.radii.R300,
};
const outline = (lineColor: string): string => `0 0 0 ${config.borderWidth.B300} ${lineColor}`;

/** Keeps the caret apart from the edge of a format: Chromium cannot place it there otherwise. */
export const InlineChromiumBugfix = style({
  fontSize: 0,
  lineHeight: 0,
});

export const Paragraph = style({
  margin: 0,
});

export const Heading = style({
  margin: `${config.space.S400} 0 ${config.space.S200}`,
});

/** Within as many quotes and lists the next ones move in no further, so that words keep their room. */
const DEEP = `${':is(blockquote, ul, ol) '.repeat(6)}&`;

export const BlockQuote = style({
  margin: blockMargin,
  paddingInlineStart: config.space.S200,
  borderInlineStart: `${config.borderWidth.B700} solid ${color.SurfaceVariant.ContainerLine}`,
  fontStyle: 'italic',
  selectors: {
    [DEEP]: { paddingInlineStart: 0, borderInlineStartWidth: 0 },
  },
});

export const List = style({
  margin: blockMargin,
  paddingBlock: 0,
  paddingInline: `${config.space.S600} ${config.space.S100}`,
  selectors: {
    [DEEP]: { paddingInline: 0, listStylePosition: 'inside' },
  },
});

export const Rule = style({
  // The text is as wide as its widest part: this one asks for all the room there is.
  width: '100vw',
  maxWidth: '100%',
  margin: blockMargin,
  border: 0,
  borderTop: line,
});

export const TableScroll = style({
  height: 'auto',
  margin: blockMargin,
});
export const Table = style({
  borderCollapse: 'collapse',
  // Its words stay whole.
  wordBreak: 'normal',
});
globalStyle(`${Table} :is(td, th)`, {
  maxWidth: toRem(CELL_MAX_WIDTH),
  padding: `${config.space.S100} ${config.space.S200}`,
  border: line,
  overflowWrap: 'break-word',
  textAlign: 'start',
});
globalStyle(`${Table} caption`, {
  padding: config.space.S100,
});

export const Summary = style({
  cursor: 'pointer',
});

// Code runs from the left, whatever the text around it does.
export const Code = style({
  ...pill,
  padding: `0 ${config.space.S100}`,
  backgroundColor: color.SurfaceVariant.Container,
  border: line,
  direction: 'ltr',
  unicodeBidi: 'isolate',
  fontFamily: 'monospace',
});

export const CodeBlock = style({
  ...pill,
  margin: blockMargin,
  backgroundColor: color.SurfaceVariant.Container,
  border: line,
  direction: 'ltr',
  fontStyle: 'normal',
  textAlign: 'left',
  overflow: 'hidden',
});
export const CodeBlockInternal = style({
  width: 'max-content',
  minWidth: '100%',
  padding: config.space.S200,
  fontFamily: 'monospace',
  tabSize: 4,
  whiteSpace: 'pre',
});
export const CodeBlockHeader = style({
  gap: config.space.S200,
  padding: `0 ${config.space.S100} 0 ${config.space.S200}`,
  borderBottomWidth: config.borderWidth.B300,
  whiteSpace: 'normal',
});
/** A title that is the name of a file. */
export const CodeBlockFile = style({
  fontFamily: 'monospace',
});
export const CodeBlockScroll = style({
  height: 'auto',
});
export const CodeBlockFolded = style({
  maxHeight: toRem(FOLDED_CODE_HEIGHT),
});

export const Mention = recipe({
  base: {
    ...pill,
    padding: `0 ${toRem(2)}`,
    backgroundColor: color.SurfaceVariant.Container,
    boxShadow: outline(color.SurfaceVariant.ContainerLine),
    fontWeight: config.fontWeight.W500,
  },
  variants: {
    highlight: {
      true: {
        color: diracColor.OnMentionPill,
        backgroundColor: diracColor.MentionPill,
        boxShadow: outline(diracColor.MentionPillLine),
      },
    },
    /** With the caret on it. */
    focus: {
      true: { boxShadow: outline(color.SurfaceVariant.OnContainer) },
    },
  },
});

export const Command = recipe({
  base: {
    ...pill,
    padding: `0 ${toRem(2)}`,
    fontWeight: config.fontWeight.W500,
  },
  variants: {
    /** With the caret on it. */
    focus: {
      true: { boxShadow: outline(color.SurfaceVariant.OnContainer) },
    },
    /** The one that the message runs. */
    active: {
      true: {
        color: color.Warning.OnContainer,
        backgroundColor: color.Warning.Container,
        boxShadow: outline(color.Warning.ContainerLine),
      },
    },
  },
});

export const EmoticonBase = style({
  display: 'inline-block',
  // A little less than its height, so that no line is taller for it.
  marginBlock: '-0.05em',
  verticalAlign: 'middle',
  lineHeight: 0,
});
/** A third larger than the text, in a line as high as any other. */
export const Emoticon = recipe({
  base: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '1em',
    height: '1em',
    fontSize: '1.3333em',
    lineHeight: '1em',
    verticalAlign: 'top',
    borderRadius: config.radii.R300,
  },
  variants: {
    /** With the caret on it. */
    focus: {
      true: { boxShadow: outline(color.SurfaceVariant.OnContainer) },
    },
  },
});
export const EmoticonImg = style({
  width: 'auto',
  maxWidth: '8em',
  height: '1em',
  objectFit: 'contain',
});

export const InlinePicture = style({
  display: 'inline-block',
  maxWidth: '100%',
  verticalAlign: 'bottom',
});
export const InlinePictureImg = style({
  display: 'block',
  maxWidth: `min(100%, ${toRem(IMG_MAX_WIDTH)})`,
  maxHeight: toRem(IMG_MAX_HEIGHT),
  objectFit: 'contain',
});
export const InlinePictureButton = style({
  ...pill,
  maxWidth: toRem(IMG_MAX_WIDTH),
  padding: `0 ${config.space.S100}`,
  backgroundColor: color.SurfaceVariant.Container,
  border: line,
  cursor: 'pointer',
});

export const Spoiler = recipe({
  base: {
    ...pill,
    padding: `0 ${config.space.S100}`,
    backgroundColor: color.SurfaceVariant.ContainerActive,
  },
  variants: {
    closed: {
      true: { cursor: 'pointer' },
    },
    // Its box is as large as what it covers.
    holds: {
      picture: { display: 'inline-block', maxWidth: '100%', verticalAlign: 'bottom' },
      blocks: { display: 'block', maxWidth: '100%' },
    },
  },
});
export const SpoilerClosed = style({});
// All that is in it, so that nothing shows through: neither a color nor a frame.
globalStyle(`${SpoilerClosed}, ${SpoilerClosed} *`, {
  visibility: 'hidden !important' as 'hidden',
});

/** What a search found. */
export const highlightText = style({
  color: 'black',
  backgroundColor: 'yellow',
});
/** A keyword of the user, or their name. */
export const NotificationTextMatch = style({
  color: 'inherit',
  backgroundColor: diracColor.MentionPill,
  borderRadius: config.radii.R300,
});

/**
 * Text in the color its sender gave it, or as near to that as each theme can
 * show. An element with this class has the variables of its text.
 */
export const Ink = style({
  selectors: {
    [`.${lightTheme} &`]: { color: 'var(--ink-light, inherit)' },
    [`.${darkTheme} &`]: { color: 'var(--ink-dark, inherit)' },
  },
});
