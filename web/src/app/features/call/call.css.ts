import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

/** Under the screen of a call: its buttons, or what became of it. */
export const Foot = style({
  containerType: 'inline-size',
  flexShrink: 0,
  padding: config.space.S400,
});

/** A call less than 500 pixels wide, without the padding of `Foot`. */
const NARROW = `(max-width: ${467.98 / 16}rem)`;

/** Around the buttons of a call, and around what is under a list of people. */
export const Strip = style({ padding: config.space.S300 });

/** One of the two halves of the strip: in a narrow call its parts lie over one another. */
export const StripHalf = style({
  flexGrow: 1,
  '@container': { [NARROW]: { flexDirection: 'column' } },
});

const line = style({ height: toRem(24) });
export const StripLine = line;
/** A line that is there only where the parts it divides are side by side. */
export const WideLine = style([line, { '@container': { [NARROW]: { display: 'none' } } }]);

/** Where the call's screen lies: the frame itself is in the layer of the page. */
export const Place = style({ flexGrow: 1, minHeight: 0, minWidth: 0 });

/** What stands in the middle of the place of a call that is not there yet. */
export const Middle = style({
  minHeight: '100%',
  padding: config.space.S400,
  // The scroll container leaves this for its bar.
  paddingRight: 0,
});

/** The same with the way in always in sight: only the people over it are scrolled. */
export const Apart = style({
  width: '100%',
  height: '100%',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  // Only letters so large that the way in alone is higher than the window.
  overflowY: 'auto',
  scrollbarWidth: 'none',
});
const apart = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  width: '100%',
  maxWidth: toRem(382 + 32),
});
export const ApartPeople = style([
  apart,
  {
    marginTop: 'auto',
    minHeight: 0,
    padding: `${config.space.S400} ${config.space.S400} 0`,
    overflowY: 'auto',
    scrollbarWidth: 'none',
    selectors: { '&:empty': { display: 'none' } },
  },
]);
export const WayIn = style([
  apart,
  {
    flexShrink: 0,
    marginBottom: 'auto',
    padding: `${config.space.S100} ${config.space.S400} ${config.space.S200}`,
    selectors: { '&:first-child, :empty + &': { marginTop: 'auto' } },
  },
]);

export const Member = style({ padding: config.space.S300 });

/** Around the reason under the buttons. */
export const Reason = style({ padding: config.space.S200 });
