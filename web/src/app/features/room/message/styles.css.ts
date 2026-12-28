import { globalStyle, keyframes, style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';
import { NARROW_PAGE } from '../../../utils/textScale';

/** A device with something that hovers, and room for what shows then. */
const HOVERS =
  '(min-width: 751px) and (hover: hover) and (pointer: fine), (min-width: 751px) and (any-hover: hover) and (any-pointer: fine)';
const TOUCH_ONLY = '(hover: none) and (pointer: coarse)';

// --- The row

export const Row = style({
  // Sideways belongs to the app (`SwipeReply`).
  touchAction: 'pan-y pinch-zoom',
  // A finger that rests opens the menu, and selects nothing.
  '@media': {
    [TOUCH_ONLY]: { userSelect: 'none', WebkitUserSelect: 'none', WebkitTouchCallout: 'none' },
  },
});
globalStyle(`${Row} a`, {
  '@media': { [TOUCH_ONLY]: { WebkitTouchCallout: 'none' } },
});
globalStyle(`:root[data-pointer='mouse'] ${Row}`, {
  '@media': {
    [TOUCH_ONLY]: { userSelect: 'text', WebkitUserSelect: 'text', WebkitTouchCallout: 'default' },
  },
});

/** The pointer is on the row: seen by the style sheet alone, which draws nothing again. */
const pointedAt = `:where(:root:not(.${NARROW_PAGE})) ${Row}:hover`;
/** The keyboard has its focus in the row; after a click it has not. */
const keyboardIn = `${Row}[data-keyboard-focus='true']`;

/**
 * Starts as the pointer comes to be on the row, also where the row came under
 * a pointer that rests: no event of the pointer tells of that.
 */
export const PointerCame = keyframes({ to: { visibility: 'inherit' } });
export const PointerSense = style({
  '@media': {
    [HOVERS]: {
      selectors: {
        [`${pointedAt} > &::before`]: {
          content: '',
          position: 'absolute',
          pointerEvents: 'none',
          animation: `${PointerCame} 1ms`,
        },
        // Not for the rows that pass under it (`markScrolling.ts`).
        [`[data-scrolling] ${Row}:hover > &::before`]: { content: 'none', animation: 'none' },
      },
    },
  },
});

// --- Who sent it, and when

const line = { display: 'flex', minWidth: 0 } as const;
export const Picture = style({ cursor: 'pointer' });
export const Head = style([line, { alignItems: 'baseline', gap: config.space.S100 }]);
export const Who = style([
  line,
  {
    flexGrow: 1,
    alignItems: 'baseline',
    gap: config.space.S200,
    marginRight: config.space.S200,
  },
]);
export const Role = style({ display: 'flex', flexShrink: 0, alignSelf: 'center' });
/** Of a name with the ID beside it the most is kept, and the ID gives way. */
export const NameBesideId = style({ flexShrink: 0, maxWidth: '60%' });
/** Whose it is, for as long as the row is looked at. */
export const PointedId = style({
  display: 'none',
  minWidth: 0,
  // Before the name and the time do.
  flexShrink: 1000,
  gap: config.space.S100,
  '@media': { [HOVERS]: { selectors: { [`${pointedAt} &`]: { display: 'flex' } } } },
  selectors: { [`${keyboardIn} &`]: { display: 'flex' } },
});

/** In the narrow column: the name comes first in the page, and stands at the right. */
export const CompactHead = style([
  line,
  {
    alignSelf: 'flex-start',
    flexGrow: 1,
    flexDirection: 'row-reverse',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: config.space.S300,
  },
]);
/** An ID below the name needs all the room there is. */
export const CompactHeadWithId = style({ gap: config.space.S200 });
export const CompactWho = style([
  line,
  { flexDirection: 'column', alignItems: 'flex-end', maxWidth: '100%' },
]);
export const CompactName = style([
  line,
  { maxWidth: '100%', alignItems: 'baseline', gap: config.space.S200 },
]);

// --- What it says

/** As wide as what is in it: a line that loads is no wider than the words below it. */
export const Body = style({
  display: 'flex',
  flexDirection: 'column',
  width: 'fit-content',
  maxWidth: '100%',
});

/** What is told of it and done to it, below. */
export const Below = style({ display: 'flex', flexDirection: 'column' });

// --- The bar over the row

/** The suites know it by its name. */
export const MessageOptions = style({
  position: 'absolute',
  top: toRem(-30),
  right: 0,
  zIndex: 1,
  display: 'flex',
  alignItems: 'flex-start',
  gap: config.space.S100,
  padding: config.space.S100,
  // No part of what is selected over several messages.
  userSelect: 'none',
  WebkitUserSelect: 'none',
  // Out of the way of Tab and of readers, too.
  visibility: 'hidden',
  '@media': { [HOVERS]: { selectors: { [`${pointedAt} > &`]: { visibility: 'visible' } } } },
  selectors: {
    [`${keyboardIn} > &, &[data-held='true']`]: { visibility: 'visible' },
  },
});
export const MessageInlineReaction = style({
  width: toRem(24),
  height: toRem(24),
  padding: 0,
});

// --- The menu

export const Menu = style({ minWidth: toRem(170), outline: 'none' });
export const MenuGroup = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  padding: config.space.S100,
});
/** The red that can be read on a menu in both themes. */
export const CriticalItem = style({ color: 'var(--dirac-critical-fill)' });
export const MessageMenuItemText = style({ flexGrow: 1 });
export const QuickReactions = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: config.space.S200,
  padding: config.space.S200,
});
/** A single class: the sheets build a selector from it. */
export const MessageQuickReaction = style({ width: toRem(32), height: toRem(32), padding: 0 });

// --- What is told below the words

export const Told = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S200,
  marginTop: config.space.S100,
});
export const Critical = style({ color: color.Critical.Main });
export const WithIcon = style([line, { alignItems: 'center', gap: config.space.S100 }]);
export const IconInLine = style({ flexShrink: 0 });

/** An underlined word with room for a finger around it. */
export const MessageFailedToSendAction = style([
  DefaultReset,
  {
    padding: `${config.space.S100} ${config.space.S200}`,
    borderRadius: config.radii.R300,
    color: 'inherit',
    textDecoration: 'underline',
    cursor: 'pointer',
    selectors: {
      '&:focus-visible': { outline: `${toRem(3)} solid ${color.Other.FocusRing}` },
      '&:is(:disabled, [aria-disabled=true])': {
        opacity: config.opacity.Disabled,
        cursor: 'not-allowed',
      },
    },
  },
]);
/** In line with the words above, whichever line it is on. */
export const Acts = style({
  display: 'flex',
  flexWrap: 'wrap',
  columnGap: config.space.S400,
  marginLeft: `calc(-1 * ${config.space.S200})`,
});

export const Upload = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  maxWidth: toRem(400),
  marginTop: config.space.S100,
});
export const UploadBar = style([line, { alignItems: 'center', gap: config.space.S200 }]);

export const KeysFrom = style([
  line,
  { alignItems: 'center', gap: config.space.S100, marginTop: config.space.S100 },
]);
