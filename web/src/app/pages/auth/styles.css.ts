import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, lightTheme, toRem } from 'folds';

const compact = 'screen and (max-width: 48rem)';
// A wide window too low for the form with its usual margins.
const short = 'screen and (width > 48rem) and (height < 44rem)';

export const AuthLayout = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.4fr)',
  gridTemplateRows: '1fr auto 1fr',
  gridTemplateAreas: '". ." "brand content" ". footer"',
  columnGap: toRem(64),
  minHeight: '100%',
  width: '100%',
  maxWidth: toRem(848),
  margin: 'auto',
  padding: toRem(32),
  color: color.Surface.OnContainer,
  '@media': {
    [short]: {
      paddingBlock: toRem(16),
    },
    [compact]: {
      gridTemplateColumns: 'minmax(0, 1fr)',
      gridTemplateRows: '1fr auto auto 1fr',
      gridTemplateAreas: '"." "brand" "content" "footer"',
      maxWidth: toRem(440),
      padding: toRem(24),
    },
  },
});

export const AuthBrand = style({
  gridArea: 'brand',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: config.space.S300,
  overflowWrap: 'anywhere',
  '@media': {
    [compact]: { flexDirection: 'row', gap: config.space.S100, paddingBottom: toRem(28) },
  },
});
globalStyle(`${AuthBrand} svg`, {
  '@media': { [compact]: { width: toRem(44), height: toRem(44) } },
});

export const AuthContent = style({
  gridArea: 'content',
  // Reserve the ordinary form's space before discovery supplies its fields.
  // Extra providers and longer flows can still grow the scroll area.
  minHeight: toRem(504),
  selectors: {
    '&[data-extended]': { minHeight: toRem(576) },
  },
  paddingLeft: toRem(64),
  borderLeft: `1px solid ${color.Surface.ContainerLine}`,
  minWidth: 0,
  '@media': { [compact]: { paddingLeft: 0, borderLeft: 0 } },
});

export const AddAccountContent = style({
  width: '100%',
  padding: config.space.S400,
  paddingBottom: config.space.S700,
  gap: config.space.S400,
});

export const AuthFooter = style({
  gridArea: 'footer',
  alignSelf: 'end',
  paddingTop: toRem(32),
  // Under the form, on its axis: past the line and the space beside it.
  paddingLeft: `calc(${toRem(64)} + 1px)`,
  '@media': {
    [short]: { paddingTop: toRem(24) },
    [compact]: { paddingLeft: 0 },
  },
});

[AuthContent, AddAccountContent].forEach((area) => {
  // The fields stand out from the page by a light fill, not a bright line.
  const field = `${area} div:has(> input[id^="auth-"])`;
  globalStyle(field, {
    backgroundColor: 'color-mix(in srgb, currentColor 5%, transparent)',
  });
  // On the light page that fill alone barely sets them apart, and the
  // theme's outline is lighter than it: a little more fill and a quiet line.
  globalStyle(`:root.${lightTheme} ${field}`, {
    backgroundColor: 'color-mix(in srgb, currentColor 7%, transparent)',
  });
  globalStyle(`:root.${lightTheme} ${field}:not(:has(input:focus))`, {
    boxShadow: 'inset 0 0 0 1px #C9C9C9',
  });
  globalStyle(`${field} button:not(:hover):not(:active):not(:focus-visible)`, {
    backgroundColor: 'transparent',
  });
  globalStyle(`${area} button[type="submit"]`, { scrollMarginBottom: config.space.S400 });
  globalStyle(`${area} a:focus-visible`, {
    outline: `2px solid ${color.Other.FocusRing}`,
    outlineOffset: '2px',
  });
});
