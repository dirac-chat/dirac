import { createVar, globalStyle, keyframes, style, styleVariants } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { DefaultReset, color, config, toRem } from 'folds';
import { diracColor } from '../../../../colors.css';

// --- One entry of a timeline

const space = createVar();
/** The room above an entry. */
export const Space = styleVariants(
  {
    '0': config.space.S0,
    '100': config.space.S100,
    '200': config.space.S200,
    '300': config.space.S300,
    '400': config.space.S400,
    '500': config.space.S500,
  },
  (size) => ({ vars: { [space]: size } })
);

export const Entry = style([
  DefaultReset,
  {
    position: 'relative',
    marginTop: space,
    padding: `${config.space.S100} ${config.space.S200} ${config.space.S100} ${config.space.S400}`,
    borderRadius: `0 ${config.radii.R400} ${config.radii.R400} 0`,
  },
]);

/** Stands close to another such entry right before it. */
export const AutoCollapse = style({
  selectors: { '& + &': { marginTop: 0 } },
});
export const Collapsed = style({ marginTop: 0 });

// The marks of an entry. Of several at once the later one covers the others.
export const Mentioned = style({
  backgroundColor: diracColor.MentionSurface,
  borderLeft: `${toRem(3)} solid ${diracColor.MentionBar}`,
});
export const Selected = style({ backgroundColor: color.Surface.ContainerActive });
// The live suites look for the mark by the names of its animation and class.
const highlightPulse = keyframes({
  '0%, 100%': { backgroundColor: color.Primary.Container },
  '50%': { backgroundColor: color.Primary.ContainerActive },
});
export const Highlighted = style(
  { animation: `${highlightPulse} 1s ease-in-out infinite` },
  'highlight_true'
);

// --- Its columns

export const Content = style({
  display: 'flex',
  flexDirection: 'column',
  flexGrow: 1,
  minWidth: 0,
});

export const Modern = style([DefaultReset, { display: 'flex', gap: config.space.S300 }]);
export const ModernBefore = style({ display: 'flex', flexShrink: 0, minWidth: toRem(36) });

export const Compact = style([DefaultReset, { display: 'flex', gap: config.space.S200 }]);
export const CompactBefore = style({
  flexShrink: 0,
  display: 'flex',
  justifyContent: 'space-between',
  gap: config.space.S300,
  width: toRem(170),
});

// --- What stands in them

/** Around a picture of 36 px, which begins 4 px below the top: the hats of Christmas count on both. */
export const AvatarBase = style({
  display: 'flex',
  alignSelf: 'flex-start',
  paddingTop: toRem(4),
  // No part of what is selected over several messages.
  userSelect: 'none',
  WebkitUserSelect: 'none',
  transition: 'transform 200ms cubic-bezier(0, 0.8, 0.67, 0.97)',
  selectors: { '&:hover': { transform: `translateY(${toRem(-2)})` } },
});

export const Username = style({
  minWidth: 0,
  overflow: 'hidden',
  whiteSpace: 'nowrap',
  textOverflow: 'ellipsis',
  selectors: {
    'button&': { cursor: 'pointer' },
    'button&:is(:hover, :focus-visible)': { textDecoration: 'underline' },
  },
});
export const UsernameBold = style({ fontWeight: 550 });

export const Words = recipe({
  base: {
    // Each line runs, and stands, as its first strong letter says.
    unicodeBidi: 'plaintext',
    textAlign: 'start',
    wordBreak: 'break-word',
  },
  variants: {
    preWrap: { true: { whiteSpace: 'pre-wrap' } },
    jumboEmoji: { true: { fontSize: '1.504em', lineHeight: '1.4962em' } },
    emote: { true: { color: color.Success.Main, fontStyle: 'italic' } },
  },
});
const words = Words.classNames.base;

globalStyle(
  `${words} :is(p, div, li, blockquote, td, th, caption, summary, h3, h4, h5, h6):not(pre *)`,
  { unicodeBidi: 'plaintext' }
);
globalStyle(`${words} [data-apart]`, { unicodeBidi: 'isolate' });
// They run with their sentence: only a name goes its own way.
globalStyle(`${words} :is(b:not([data-emote-name]), strong)`, {
  fontWeight: 'bolder',
  unicodeBidi: 'normal',
});
// From the third level on, raised and lowered letters stay as they are: they
// would shrink to nothing, and pull the row apart.
globalStyle(`${words} ${':is(sup, sub) '.repeat(3).trim()}`, {
  fontSize: 'inherit',
  verticalAlign: 'baseline',
});
