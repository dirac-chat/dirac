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

export const Member = style({ padding: config.space.S300 });

/** Around the reason under the buttons. */
export const Reason = style({ padding: config.space.S200 });
