import { createVar, style, styleVariants } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { LARGE_TEXT } from '../utils/textScale';

/** The page's own surface, above every other surface when it has to be. */
export const Above = style({ zIndex: 10000 });

/** As high as its title makes it. */
export const Head = style({
  selectors: {
    // Before the height that Folds gives it.
    '&&': {
      height: 'auto',
      minHeight: toRem(54),
      paddingBlock: config.space.S100,
    },
  },
});

export const Title = style({
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 2,
  overflow: 'hidden',
  overflowWrap: 'anywhere',
  selectors: { [`.${LARGE_TEXT} &`]: { display: 'block', overflow: 'visible' } },
});

// The page scrolls as one under its header. The window ends at the keyboard
// while it is open, and so does the page.
export const Scroller = style({
  flexGrow: 1,
  minHeight: 0,
  overflowX: 'hidden',
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  // A field scrolled into view keeps the button pinned under it clear.
  scrollPaddingTop: config.space.S400,
  scrollPaddingBottom: toRem(96),
});

export const Body = style({
  boxSizing: 'border-box',
  width: '100%',
  maxWidth: toRem(480),
  minHeight: '100%',
  margin: '0 auto',
  padding: `${config.space.S200} ${config.space.S400} ${config.space.S400}`,
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S400,
});

/** Fills a phone's page, so that the actions in it reach the page's end. */
export const Fill = style({
  selectors: {
    [`${Body} > &`]: { flexGrow: 1 },
  },
});

const heroColor = createVar();
const heroBackground = createVar();

export const Hero = style({
  alignSelf: 'center',
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: toRem(80),
  height: toRem(80),
  margin: `${config.space.S400} 0 ${config.space.S200}`,
  borderRadius: config.radii.Pill,
  color: heroColor,
  backgroundColor: heroBackground,
  // The keyboard leaves room for what is being typed, not for a picture.
  '@media': {
    '(max-height: 520px)': { display: 'none' },
  },
});

export const HeroTone = styleVariants({
  Primary: {
    vars: {
      [heroColor]: color.Primary.OnContainer,
      [heroBackground]: color.Primary.Container,
    },
  },
  Success: {
    vars: {
      [heroColor]: color.Success.OnContainer,
      [heroBackground]: color.Success.Container,
    },
  },
  Warning: {
    vars: {
      [heroColor]: color.Warning.OnContainer,
      [heroBackground]: color.Warning.Container,
    },
  },
  Critical: {
    vars: {
      [heroColor]: color.Critical.OnContainer,
      [heroBackground]: color.Critical.Container,
    },
  },
});
export type HeroToneName = keyof typeof HeroTone;

/**
 * What the user can do: under the text in a dialog; at the end of a phone's
 * page, where the thumb is, and in reach above the keyboard or a text longer
 * than the screen.
 */
export const Actions = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
  selectors: {
    [`${Body} &`]: { marginTop: 'auto' },
    // Pinned, unless something under it has to be read too.
    [`${Body} &:last-child`]: {
      position: 'sticky',
      bottom: 0,
      zIndex: 1,
      marginBottom: `calc(-1 * ${config.space.S400})`,
      paddingTop: config.space.S200,
      paddingBottom: config.space.S400,
      backgroundColor: color.Surface.Container,
    },
  },
});

/**
 * The button that sends a form with more under it: it stays where it is, and
 * is pinned to the end of a phone's page while its place is out of sight,
 * such as under the keyboard.
 */
export const Submit = style({
  display: 'flex',
  flexDirection: 'column',
  selectors: {
    [`${Body} &`]: {
      position: 'sticky',
      bottom: 0,
      zIndex: 1,
      paddingBottom: config.space.S200,
      marginBottom: `calc(-1 * ${config.space.S200})`,
      backgroundColor: color.Surface.Container,
    },
  },
});

/** The last, quiet choice of a step: at the end of a phone's page. */
export const End = style({
  selectors: {
    [`${Body} &`]: { marginTop: 'auto' },
  },
});
