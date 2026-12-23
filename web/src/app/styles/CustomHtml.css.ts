import { globalStyle, style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { color, config, darkTheme, DefaultReset, lightTheme, toRem } from 'folds';
import { diracColor } from '../../colors.css';
import { ContainerColor } from './ContainerColor.css';

export const MarginSpaced = style({
  marginBottom: config.space.S200,
  marginTop: config.space.S200,
  selectors: {
    '&:first-child': {
      marginTop: 0,
    },
    '&:last-child': {
      marginBottom: 0,
    },
  },
});

export const Paragraph = style([DefaultReset]);

export const Heading = style([
  DefaultReset,
  MarginSpaced,
  {
    marginTop: config.space.S400,
    selectors: {
      '&:first-child': {
        marginTop: 0,
      },
    },
  },
]);

export const BlockQuote = style([
  DefaultReset,
  MarginSpaced,
  {
    paddingInlineStart: config.space.S200,
    borderInlineStart: `${config.borderWidth.B700} solid ${color.SurfaceVariant.ContainerLine}`,
    fontStyle: 'italic',
  },
]);

const BaseCode = style({
  color: color.SurfaceVariant.OnContainer,
  background: color.SurfaceVariant.Container,
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  borderRadius: config.radii.R300,
});
const CodeFont = style({
  fontFamily: 'monospace',
});

export const Code = style([
  DefaultReset,
  BaseCode,
  CodeFont,
  {
    padding: `0 ${config.space.S100}`,
  },
]);

export const Spoiler = recipe({
  base: [
    DefaultReset,
    {
      padding: `0 ${config.space.S100}`,
      backgroundColor: color.SurfaceVariant.ContainerActive,
      borderRadius: config.radii.R300,
    },
  ],
  variants: {
    closed: {
      true: {
        cursor: 'pointer',
      },
    },
    // As large as what is in it, also where that is more than words in a line.
    holds: {
      picture: { display: 'inline-block', maxWidth: '100%' },
      blocks: { display: 'block' },
    },
  },
});
/** What is in a closed spoiler takes its place, and nothing of it is seen, heard or copied. */
export const SpoilerClosed = style({
  visibility: 'hidden',
  userSelect: 'none',
  WebkitUserSelect: 'none',
});

/** Text, and links in it, in colors of their own for each theme (`inkStyle`). */
export const OwnInk = style({
  selectors: {
    [`:root.${lightTheme} &`]: {
      color: 'var(--ink-light)',
      vars: { '--tc-link': 'var(--ink-link-light)' },
    },
    [`:root.${darkTheme} &`]: {
      color: 'var(--ink-dark)',
      vars: { '--tc-link': 'var(--ink-link-dark)' },
    },
  },
});

export const CodeBlock = style([
  DefaultReset,
  BaseCode,
  MarginSpaced,
  {
    fontStyle: 'normal',
    position: 'relative',
    overflow: 'hidden',
  },
]);
export const CodeBlockHeader = style([
  ContainerColor({ variant: 'Surface' }),
  {
    padding: `0 ${config.space.S200} 0 ${config.space.S300}`,
    borderBottomWidth: config.borderWidth.B300,
    gap: config.space.S200,
  },
]);
/** What its sender calls the code: in the letters of the code, not in the app's. */
export const CodeBlockName = style([CodeFont, { fontWeight: config.fontWeight.W400 }]);
export const CodeBlockLines = style({
  flexShrink: 0,
});
export const CodeBlockInternal = style([
  CodeFont,
  {
    padding: `${config.space.S200} ${config.space.S200} 0`,
    minWidth: toRem(200),
    tabSize: 4,
  },
]);

export const CodeBlockBottomShadow = style({
  position: 'absolute',
  bottom: 0,
  left: 0,
  right: 0,
  pointerEvents: 'none',

  height: config.space.S400,
  background: `linear-gradient(to top, #00000022, #00000000)`,
});

export const List = style([
  DefaultReset,
  MarginSpaced,
  {
    padding: `0 ${config.space.S100}`,
    paddingInlineStart: config.space.S600,
  },
]);

// Lists and quotes further within each other than anyone writes them go no
// further in, so that there is room for their words on a phone.
const MOST_INDENTED = 6;
globalStyle(`:is(${List}, ${BlockQuote}) `.repeat(MOST_INDENTED + 1).trim(), {
  paddingInlineStart: 0,
  borderInlineStartWidth: 0,
});

/** A table is as wide as its words need, and scrolls in its message when that is too wide. */
export const TableScroll = style([MarginSpaced, { maxWidth: '100%', overflowX: 'auto' }]);
export const Table = style({ borderCollapse: 'collapse' });
globalStyle(`${Table} :is(td, th)`, {
  padding: `${config.space.S100} ${config.space.S200}`,
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  // Only a word that is longer than a cell may be is broken.
  wordBreak: 'normal',
  overflowWrap: 'break-word',
  maxWidth: toRem(320),
  textAlign: 'start',
});

/** The largest a picture within the text of a message is, in pixels. */
export const IMG_MAX_WIDTH = 296;
export const IMG_MAX_HEIGHT = 640;

export const InlinePicture = style([
  DefaultReset,
  MarginSpaced,
  {
    display: 'inline-block',
    maxWidth: `min(100%, ${toRem(IMG_MAX_WIDTH)})`,
  },
]);

export const InlinePictureImg = style([
  DefaultReset,
  {
    maxWidth: '100%',
    maxHeight: toRem(IMG_MAX_HEIGHT),
    objectFit: 'contain',
    borderRadius: config.radii.R300,
  },
]);

export const InlinePictureButton = style({
  border: 0,
  padding: 0,
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  textAlign: 'start',
  textDecoration: 'underline',
  cursor: 'pointer',
});

export const InlineChromiumBugfix = style({
  fontSize: 0,
  lineHeight: 0,
});

export const Mention = recipe({
  base: [
    DefaultReset,
    {
      backgroundColor: color.SurfaceVariant.Container,
      color: color.SurfaceVariant.OnContainer,
      boxShadow: `0 0 0 ${config.borderWidth.B300} ${color.SurfaceVariant.ContainerLine}`,
      padding: `0 ${toRem(2)}`,
      borderRadius: config.radii.R300,
      fontWeight: config.fontWeight.W500,
    },
  ],
  variants: {
    highlight: {
      true: {
        backgroundColor: diracColor.MentionPill,
        color: diracColor.OnMentionPill,
        boxShadow: `0 0 0 ${config.borderWidth.B300} ${diracColor.MentionPillLine}`,
      },
    },
    focus: {
      true: {
        boxShadow: `0 0 0 ${config.borderWidth.B300} ${color.SurfaceVariant.OnContainer}`,
      },
    },
  },
});

export const Command = recipe({
  base: [
    DefaultReset,
    {
      padding: `0 ${toRem(2)}`,
      borderRadius: config.radii.R300,
      fontWeight: config.fontWeight.W500,
    },
  ],
  variants: {
    focus: {
      true: {
        boxShadow: `0 0 0 ${config.borderWidth.B300} ${color.Warning.OnContainer}`,
      },
    },
    active: {
      true: {
        backgroundColor: color.Warning.Container,
        color: color.Warning.OnContainer,
        boxShadow: `0 0 0 ${config.borderWidth.B300} ${color.Warning.ContainerLine}`,
      },
    },
  },
});

export const EmoticonBase = style([
  DefaultReset,
  {
    display: 'inline-block',
    padding: '0.05rem',
    height: '1em',
    maxWidth: '100%',
    verticalAlign: 'middle',
  },
]);

export const Emoticon = recipe({
  base: [
    DefaultReset,
    {
      display: 'inline-flex',
      justifyContent: 'center',
      alignItems: 'center',

      height: '1em',
      minWidth: '1em',
      maxWidth: '100%',
      fontSize: '1.33em',
      lineHeight: '1em',
      verticalAlign: 'middle',
      position: 'relative',
      top: '-0.35em',
      borderRadius: config.radii.R300,
      // The emoji is a void element. Without this, tapping it on mobile selects
      // the void (the "white border") and blurs the composer — collapsing the
      // keyboard / emoji board. Making the visual unselectable means a tap falls
      // through to placing a caret in the editable text instead.
      userSelect: 'none',
      WebkitUserSelect: 'none',
      WebkitTouchCallout: 'none',
    },
  ],
  variants: {
    focus: {
      true: {
        boxShadow: `0 0 0 ${config.borderWidth.B300} ${color.SurfaceVariant.OnContainer}`,
      },
    },
  },
});

export const EmoticonImg = style([
  DefaultReset,
  {
    height: '1em',
    // As wide as its picture is for this height, but not wider than ten others.
    maxWidth: 'min(100%, 10em)',
    objectFit: 'contain',
    cursor: 'default',
  },
]);

export const highlightText = style([
  DefaultReset,
  {
    backgroundColor: 'yellow',
    color: 'black',
  },
]);

export const NotificationTextMatch = style({
  color: 'inherit',
  backgroundColor: 'rgba(250, 166, 26, 0.24)',
  borderBottom: '1px solid rgba(250, 166, 26, 0.5)',
  borderRadius: '2px',
});
