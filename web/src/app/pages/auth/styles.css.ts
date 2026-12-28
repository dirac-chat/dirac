import { createContainer, createVar, fallbackVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, lightTheme, toRem } from 'folds';

const { space } = config;

/** The whole window, whose size the arrangement goes by: counted in the text size in use. */
const windowSize = createContainer();
export const Window = style({
  containerType: 'size',
  containerName: windowSize,
  width: '100%',
  height: '100%',
});
const COMPACT = `${windowSize} (max-width: 48rem)`;
const WIDE_AND_LOW = `${windowSize} (min-width: 48.01rem) and (max-height: 43.99rem)`;

/** Around everything; what does not fit scrolls. */
export const Around = style({
  backgroundColor: color.Background.Container,
  color: color.Background.OnContainer,
});

/*
 * The name at the left and the page at the right, both in the middle of the
 * window; the footer takes of the room below them, as much as is left above.
 */
export const Frame = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.4fr)',
  gridTemplateRows: '1fr auto 1fr',
  gridTemplateAreas: '". ." "brand page" ". footer"',
  columnGap: toRem(64),
  width: '100%',
  maxWidth: toRem(848),
  minHeight: '100%',
  marginInline: 'auto',
  padding: space.S700,
  '@container': {
    [WIDE_AND_LOW]: { paddingBlock: space.S400 },
    [COMPACT]: {
      gridTemplateColumns: 'minmax(0, 1fr)',
      gridTemplateRows: '1fr auto auto 1fr',
      gridTemplateAreas: '"." "brand" "page" "footer"',
      maxWidth: toRem(440),
      padding: space.S600,
    },
  },
});

export const Brand = style({
  gridArea: 'brand',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: space.S300,
  // A client may have a long name of its own.
  overflowWrap: 'anywhere',
  textAlign: 'center',
  '@container': {
    [COMPACT]: { flexDirection: 'row', gap: space.S100, paddingBottom: toRem(28) },
  },
});

/** The mark, which has a size of its own for each arrangement. */
export const Mark = style({ display: 'flex', flexShrink: 0 });
globalStyle(`${Mark} > svg`, {
  width: toRem(88),
  height: toRem(88),
  '@container': { [COMPACT]: { width: toRem(44), height: toRem(44) } },
});

const line = `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`;

export const Page = style({
  gridArea: 'page',
  display: 'flex',
  flexDirection: 'column',
  gap: space.S400,
  // Room for what most homeservers offer, so that nothing jumps as one answers.
  minHeight: toRem(504),
  paddingLeft: toRem(64),
  borderLeft: line,
  selectors: { '&[data-tall]': { minHeight: toRem(576) } },
  '@container': { [COMPACT]: { paddingLeft: 0, borderLeft: 'none' } },
});

export const Footer = style({
  gridArea: 'footer',
  alignSelf: 'end',
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'center',
  gap: space.S300,
  paddingTop: space.S700,
  // Under the middle of the page, whose line and room beside it are not the footer's.
  paddingLeft: `calc(${toRem(64)} + ${config.borderWidth.B300})`,
  '@container': {
    [COMPACT]: { paddingLeft: 0 },
    [WIDE_AND_LOW]: { paddingTop: space.S600 },
  },
});

export const AddAccountContent = style({
  width: '100%',
  padding: space.S400,
  paddingBottom: space.S700,
  gap: space.S400,
});

/*
 * The fields of these pages, on a page of their own and in Add Account: a
 * faint fill of their text's own color, and a thin line.
 */
const fieldFill = createVar();
const fieldLine = createVar();
globalStyle(`:root.${lightTheme}`, { vars: { [fieldFill]: '7%', [fieldLine]: '#C9C9C9' } });
export const FieldBox = style({
  selectors: {
    // Before the fill and the line of the design system's own fields.
    '&&': {
      backgroundColor: `color-mix(in srgb, currentColor ${fallbackVar(
        fieldFill,
        '5%'
      )}, transparent)`,
      boxShadow: `inset 0 0 0 ${config.borderWidth.B300} ${fallbackVar(
        fieldLine,
        color.Background.ContainerLine
      )}`,
    },
  },
});
// Their buttons lie on that fill, and have one of their own only while in use.
globalStyle(`${FieldBox}${FieldBox} button:not(:hover, :active, :focus-visible)`, {
  backgroundColor: 'transparent',
});

globalStyle(`${Page} a:focus-visible, ${AddAccountContent} a:focus-visible`, {
  outline: `${config.borderWidth.B500} solid ${color.Other.FocusRing}`,
  outlineOffset: toRem(2),
});

/** The button that sends a form: with it in view, some room is kept below. */
export const Submit = style({ width: '100%', scrollMarginBottom: space.S400 });

export const TokenFailure = style({
  display: 'flex',
  alignItems: 'flex-start',
  gap: space.S300,
  padding: space.S300,
  borderRadius: config.radii.R400,
  backgroundColor: color.Critical.Container,
  color: color.Critical.OnContainer,
});

/** One line of the hint about usernames. */
export const HintLines = style({
  display: 'flex',
  flexDirection: 'column',
  gap: space.S100,
  padding: space.S200,
  paddingTop: 0,
});
