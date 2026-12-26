// How formatted text looks: in messages, and in the message box while it is
// written. What applies to a whole message, such as the direction of its
// lines, is in `components/message/layout/layout.css.ts`.

import { StyleRule, globalStyle, style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { DefaultReset, color, config, darkTheme, lightTheme, toRem } from 'folds';
import { diracColor } from '../../colors.css';

/** Pictures in a text are no larger than this, in pixels. */
export const IMG_MAX_WIDTH = 296;
export const IMG_MAX_HEIGHT = 640;

/** Longer lines than this break in the cells of a table, in pixels. */
const CELL_MAX_WIDTH = 320;

const line = `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`;
const outline = (lineColor: string): string => `0 0 0 ${config.borderWidth.B300} ${lineColor}`;

/** Room above and below a block, but none at the edges of what it stands in. */
const apart = (above: string = config.space.S200): StyleRule => ({
  marginBlock: `${above} ${config.space.S200}`,
  selectors: {
    '&:first-child': { marginTop: 0 },
    '&:last-child': { marginBottom: 0 },
  },
});

/** A few letters on a ground of their own. */
const pill = {
  color: color.SurfaceVariant.OnContainer,
  borderRadius: config.radii.R300,
};
const letters = { fontWeight: config.fontWeight.W500, padding: `0 ${toRem(2)}` };
const box = { ...pill, background: color.SurfaceVariant.Container, border: line };
const monospace = { fontFamily: 'monospace' };

/** Keeps the caret apart from the edge of a format: Chromium cannot place it there otherwise. */
export const InlineChromiumBugfix = style({
  fontSize: 0,
  lineHeight: 0,
});

/** A line in the message box: these follow each other without any room. */
export const Paragraph = style([DefaultReset]);
/** A paragraph of a message. */
export const ApartParagraph = style([DefaultReset, apart()]);

export const Heading = style([DefaultReset, apart(config.space.S400)]);

export const BlockQuote = style([
  DefaultReset,
  apart(),
  {
    paddingInlineStart: config.space.S200,
    borderInlineStart: `${config.borderWidth.B700} solid ${color.SurfaceVariant.ContainerLine}`,
    fontStyle: 'italic',
  },
]);

export const List = style([
  DefaultReset,
  apart(),
  { paddingInline: `${config.space.S600} ${config.space.S100}` },
]);

/** Within as many quotes and lists the next ones move in no further, so that words keep their room. */
const DEEP = 6;
const within = `:is(${BlockQuote}, ${List}) `.repeat(DEEP);
[BlockQuote, List].forEach((block) =>
  globalStyle(`${within}${block}`, { paddingInlineStart: 0, borderInlineStartWidth: 0 })
);

export const Rule = style({
  // The text is as wide as its widest part: this one asks for all the room there is.
  width: '100vw',
  maxWidth: '100%',
  margin: `${config.space.S200} 0`,
  border: 0,
  borderTop: line,
});

export const TableScroll = style([apart(), { maxWidth: '100%', overflowX: 'auto' }]);
export const Table = style({ borderCollapse: 'collapse' });
globalStyle(`${Table} :is(td, th)`, {
  maxWidth: toRem(CELL_MAX_WIDTH),
  padding: `${config.space.S100} ${config.space.S200}`,
  border: line,
  // Lines break between words.
  wordBreak: 'normal',
  overflowWrap: 'break-word',
  textAlign: 'start',
});

export const Code = style([
  DefaultReset,
  { ...box, ...monospace, padding: `0 ${config.space.S100}` },
]);

export const CodeBlock = style([
  DefaultReset,
  apart(),
  { ...box, position: 'relative', overflow: 'hidden', fontStyle: 'normal' },
]);
export const CodeBlockHeader = style([
  DefaultReset,
  {
    gap: config.space.S200,
    padding: `0 ${config.space.S200} 0 ${config.space.S300}`,
    color: color.Surface.OnContainer,
    backgroundColor: color.Surface.Container,
    borderColor: color.Surface.ContainerLine,
    borderBottomWidth: config.borderWidth.B300,
  },
]);
/** A title in its sender's words. */
export const CodeBlockFile = style({
  ...monospace,
  fontWeight: config.fontWeight.W400,
});
export const CodeBlockInternal = style({
  ...monospace,
  minWidth: toRem(200),
  padding: config.space.S200,
  paddingBottom: 0,
  tabSize: 4,
});
/** A long block that is folded has a shadow at its end. */
export const CodeBlockFolded = style({ maxHeight: toRem(300) });
export const CodeBlockShadow = style({
  position: 'absolute',
  inset: 'auto 0 0',
  height: config.space.S400,
  background: 'linear-gradient(#00000000, #00000022)',
  pointerEvents: 'none',
});

export const Mention = recipe({
  base: [
    DefaultReset,
    {
      ...pill,
      ...letters,
      backgroundColor: color.SurfaceVariant.Container,
      boxShadow: outline(color.SurfaceVariant.ContainerLine),
    },
  ],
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
  base: [DefaultReset, { ...letters, borderRadius: config.radii.R300 }],
  variants: {
    /** With the caret on it. */
    focus: {
      true: { boxShadow: outline(color.Warning.OnContainer) },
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

export const EmoticonBase = style([
  DefaultReset,
  {
    display: 'inline-block',
    maxWidth: '100%',
    height: '1em',
    padding: '0.05rem',
    verticalAlign: 'middle',
  },
]);
/** A third larger than the text, and moved up so that no line is taller for it. */
export const Emoticon = recipe({
  base: [
    DefaultReset,
    {
      position: 'relative',
      top: '-0.35em',
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      minWidth: '1em',
      maxWidth: '100%',
      height: '1em',
      fontSize: '1.33em',
      lineHeight: '1em',
      verticalAlign: 'middle',
      borderRadius: config.radii.R300,
      // A finger on one in the message box puts the caret beside it: a selected
      // emoji takes the focus from the box, and the keyboard closes.
      userSelect: 'none',
      WebkitUserSelect: 'none',
      WebkitTouchCallout: 'none',
    },
  ],
  variants: {
    /** With the caret on it. */
    focus: {
      true: { boxShadow: outline(color.SurfaceVariant.OnContainer) },
    },
  },
});
export const EmoticonImg = style([
  DefaultReset,
  {
    // Its picture keeps its proportions, up to the width of ten others.
    maxWidth: 'min(100%, 10em)',
    height: '1em',
    objectFit: 'contain',
    cursor: 'default',
  },
]);

/** The name of a custom emoji whose picture is not loaded, in the line of the text. */
export const EmojiName = style([
  DefaultReset,
  {
    display: 'inline',
    font: 'inherit',
    fontSize: '0.94em',
    color: 'inherit',
    opacity: 0.72,
    cursor: 'pointer',
    // Several in a row stand apart.
    marginInline: '0.15em',
    overflowWrap: 'anywhere',
    textAlign: 'start',
    borderRadius: config.radii.R300,
    selectors: {
      '&:hover, &:focus-visible': { opacity: 1, textDecoration: 'underline' },
    },
  },
]);

export const InlinePicture = style([
  DefaultReset,
  apart(),
  { display: 'inline-block', maxWidth: `min(100%, ${toRem(IMG_MAX_WIDTH)})` },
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
/** Words that load the picture, as a link has them. */
export const InlinePictureButton = style({
  padding: 0,
  color: 'inherit',
  background: 'transparent',
  border: 0,
  font: 'inherit',
  textAlign: 'start',
  textDecoration: 'underline',
  cursor: 'pointer',
});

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
      true: { cursor: 'pointer' },
    },
    // What does not fit into a line asks for a box.
    holds: {
      picture: { display: 'inline-block', maxWidth: '100%' },
      blocks: { display: 'block' },
    },
  },
});
/** What is covered is not seen, and not taken along by what copies the text around it. */
export const SpoilerClosed = style({
  visibility: 'hidden',
  userSelect: 'none',
  WebkitUserSelect: 'none',
});

/** What a search found. */
export const highlightText = style([DefaultReset, { color: 'black', backgroundColor: 'yellow' }]);
const KEYWORD = '250, 166, 26';
/** A keyword of the user, or their name. */
export const NotificationTextMatch = style({
  color: 'inherit',
  backgroundColor: `rgba(${KEYWORD}, 0.24)`,
  borderBottom: `1px solid rgba(${KEYWORD}, 0.5)`,
  borderRadius: 2,
});

/**
 * Text in the color its sender gave it, or as near to that as each theme can
 * show. An element with this class has the variables of its text.
 */
export const Colored = style({
  selectors: {
    [`:root.${lightTheme} &`]: { color: 'var(--text-light, inherit)' },
    [`:root.${darkTheme} &`]: { color: 'var(--text-dark, inherit)' },
  },
});
/** The same for the links in it, where it also has a ground of its own. */
export const ColoredLinks = style({
  selectors: {
    [`:root.${lightTheme} &`]: { vars: { '--tc-link': 'var(--link-light)' } },
    [`:root.${darkTheme} &`]: { vars: { '--tc-link': 'var(--link-dark)' } },
  },
});
