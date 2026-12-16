import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { DropTarget } from '../../../components/sidebar/Sidebar.css';
import { diracColor } from '../../../../colors.css';

const touch = '(pointer: coarse)';
const reducedMotion = '(prefers-reduced-motion: reduce)';
// The spaces of an account slide shut and open over 150 ms, easing out.
const slide = '150ms cubic-bezier(0, 0, 0.2, 1)';

export const DropGap = style([
  DropTarget,
  {
    position: 'relative',
    height: toRem(4),
    flexShrink: 0,
    selectors: {
      '&:first-child': { height: `calc(${config.space.S200} + ${toRem(4)})` },
      '&[data-drop-above=true]::after': { top: '50%', zIndex: 1, pointerEvents: 'none' },
    },
  },
]);

// An account's avatar row: the avatar opens the account's Home.
export const Head = style({
  position: 'relative',
  height: toRem(52),
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  margin: `0 ${toRem(6)}`,
  borderRadius: `${toRem(16)} ${toRem(16)} 0 0`,
  selectors: {
    // Dragged by mouse or finger: a faint placeholder where it was, as
    // every rail item is (Sidebar.css.ts `DragSource`).
    '&[data-drag-source=true]': {
      opacity: 0.35,
    },
    '&:has(> [data-testid="recovery-tab"][data-variant=tile])': {
      height: 'auto',
      flexDirection: 'column',
      gap: toRem(6),
      padding: `${toRem(5)} 0`,
    },
    // The open account's group: a lifted background with a hairline edge.
    '&[data-active-group=true]': {
      backgroundColor: diracColor.RailGroup,
      boxShadow: `inset 1px 1px 0 ${diracColor.RailGroupLine}, inset -1px 0 0 ${diracColor.RailGroupLine}`,
    },
    '&[data-collapsed=true]': {
      borderRadius: toRem(16),
    },
    '&[data-active-group=true][data-collapsed=true]': {
      boxShadow: `inset 0 0 0 1px ${diracColor.RailGroupLine}`,
    },
  },
});

export const Collapsible = style({
  display: 'grid',
  gridTemplateRows: '1fr',
  selectors: {
    '&[data-collapsed=true]': {
      gridTemplateRows: '0fr',
    },
    '&[data-animate=true]': {
      transition: `grid-template-rows ${slide}`,
    },
  },
  '@media': {
    [reducedMotion]: {
      transition: 'none',
    },
  },
});

export const CollapsibleInner = style({
  minHeight: 0,
  overflow: 'hidden',
});

// The spaces and the add button of an account.
export const Body = style({
  // Keeps the divider's margin inside the group's background.
  display: 'flow-root',
  margin: `0 ${toRem(6)}`,
  selectors: {
    '&[data-active-group=true]': {
      backgroundColor: diracColor.RailGroup,
      boxShadow: `inset 1px 0 0 ${diracColor.RailGroupLine}, inset -1px 0 0 ${diracColor.RailGroupLine}`,
    },
  },
});

// A hairline between the account and its spaces.
export const Divider = style({
  width: toRem(20),
  height: '1px',
  margin: `${toRem(4)} auto 0`,
  backgroundColor: diracColor.RailGroupLine,
});

export const SpacesStack = style({
  // The items' own slots keep them apart (`Slot`), so that one slid shut
  // leaves no gap.
  gap: 0,
  paddingTop: toRem(4),
  paddingBottom: 0,
});

// One item of a group, which slides shut when the group is collapsed unless
// it holds a pinned space (`RailSlot`).
export const Slot = style({
  display: 'grid',
  gridTemplateRows: '0fr',
  width: '100%',
  selectors: {
    '&[data-shown=true]': {
      gridTemplateRows: '1fr',
    },
    '&[data-animate=true]': {
      transition: `grid-template-rows ${slide}`,
    },
  },
  '@media': {
    [reducedMotion]: {
      transition: 'none',
    },
  },
});

export const SlotInner = style({
  minHeight: 0,
  overflow: 'hidden',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  // Wider than the group, so that what stands out of a tile (its badge, the
  // mark of the open space) is not cut off.
  margin: `0 ${toRem(-16)}`,
  padding: `${config.space.S300} ${toRem(16)} 0`,
  // Its margins reach over its neighbors: only its tiles take touches.
  pointerEvents: 'none',
  selectors: {
    [`${Slot}:first-child > &, ${Slot}[data-flush=true] > &`]: {
      paddingTop: toRem(6),
      marginTop: toRem(-6),
    },
    // Shut, it takes no room at all, its room above included.
    [`${Slot}[data-shown=false] > &`]: {
      paddingTop: 0,
      marginTop: 0,
    },
    [`${Slot}[data-animate=true] > &`]: {
      transition: `padding-top ${slide}, margin-top ${slide}`,
    },
  },
  '@media': {
    [reducedMotion]: {
      transition: 'none',
    },
  },
});

globalStyle(`${SlotInner} > *`, {
  pointerEvents: 'auto',
});

export const AddStack = style({
  paddingTop: config.space.S200,
  paddingBottom: toRem(2),
  '@media': {
    [touch]: {
      paddingBottom: toRem(8),
    },
  },
});

// The foot of a group: the control that collapses and expands it.
export const Foot = style({
  position: 'relative',
  margin: `0 ${toRem(6)}`,
  height: toRem(16),
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: `0 0 ${toRem(16)} ${toRem(16)}`,
  selectors: {
    '&[data-active-group=true]': {
      backgroundColor: diracColor.RailGroup,
      boxShadow: `inset 1px -1px 0 ${diracColor.RailGroupLine}, inset -1px 0 0 ${diracColor.RailGroupLine}`,
    },
  },
  '@media': {
    [touch]: {
      height: toRem(24),
    },
  },
});

export const Toggle = style({
  position: 'relative',
  width: toRem(40),
  height: toRem(16),
  padding: 0,
  border: 'none',
  background: 'none',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: toRem(6),
  color: color.Background.OnContainer,
  opacity: 0.45,
  cursor: 'pointer',
  selectors: {
    '&:hover, &:focus-visible': {
      opacity: 0.9,
      backgroundColor: diracColor.RailTileHover,
    },
    // On a touch screen the strip under the add button and a little beyond
    // the group's edge takes the tap: about 54 x 40 px.
    '&::after': {
      content: '',
      position: 'absolute',
      inset: 0,
    },
  },
  '@media': {
    [touch]: {
      width: toRem(54),
      height: toRem(24),
      selectors: {
        '&::after': {
          inset: `${toRem(-8)} 0`,
        },
      },
    },
  },
});

// The chevron turns over as the group closes.
globalStyle(`${Toggle}[data-collapsed=true] svg`, {
  transform: 'rotate(180deg)',
});
globalStyle(`${Toggle}[data-animate=true] svg`, {
  transition: `transform ${slide}`,
  '@media': {
    [reducedMotion]: {
      transition: 'none',
    },
  },
});

export const Separator = style({
  width: toRem(24),
  height: toRem(1),
  margin: `${toRem(4)} auto 0`,
  backgroundColor: color.Background.ContainerLine,
  flexShrink: 0,
});

// The amber shield at the avatar's lower left: this device or account
// needs verifying or recovery; red only for a damaged identity.
export const Shield = style({
  position: 'absolute',
  left: toRem(6),
  bottom: toRem(1),
  zIndex: 1,
  width: toRem(18),
  height: toRem(18),
  padding: 0,
  border: 'none',
  borderRadius: '50%',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  color: color.Warning.Main,
  backgroundColor: diracColor.Rail,
  boxShadow: `0 0 0 ${toRem(2)} ${diracColor.Rail}`,
  selectors: {
    '&[data-damaged=true]': {
      color: color.Critical.Main,
    },

    '[data-active-group=true] > &': {
      backgroundColor: diracColor.RailGroup,
      boxShadow: `0 0 0 ${toRem(2)} ${diracColor.RailGroup}`,
    },
    'button&': {
      cursor: 'pointer',
    },
    'button&:focus-visible': {
      outline: `${toRem(2)} solid ${color.Other.FocusRing}`,
    },
  },
});

// In the shield's place, and not one: another device of the account to
// verify, and nothing wrong with this one. Filled while it asks for it.
export const OtherDevice = style([
  Shield,
  {
    color: color.Secondary.Main,
    selectors: {
      '&[data-asks=true]': {
        color: color.Primary.OnMain,
        backgroundColor: color.Primary.Main,
      },
      '[data-active-group=true] > &[data-asks=true]': {
        backgroundColor: color.Primary.Main,
      },
    },
  },
]);

// The account's own avatar, "framed": squarer corners than a space and a
// hairline drawn over the inside of its edge.
export const AccountAvatar = style({
  position: 'relative',
  borderRadius: toRem(10),
});
globalStyle(`${AccountAvatar} > *`, {
  borderRadius: 'inherit',
});
globalStyle(`${AccountAvatar}::after`, {
  content: '',
  position: 'absolute',
  inset: 0,
  borderRadius: 'inherit',
  boxShadow: `inset 0 0 0 ${toRem(2)} ${diracColor.AvatarFrame}`,
  pointerEvents: 'none',
});

// The open account while one of its spaces is selected: a dim short bar at
// the rail's edge beside its avatar, shorter and fainter than the hover bar
// (16 px) and the selection bar (24 px).
globalStyle(`${Head} [data-account-current=true]::after`, {
  content: '',
  position: 'absolute',
  top: '50%',
  left: toRem(-12),
  width: toRem(3),
  height: toRem(10),
  marginTop: toRem(-5),
  borderRadius: `0 ${toRem(3)} ${toRem(3)} 0`,
  backgroundColor: 'currentColor',
  opacity: 0.5,
});
globalStyle(`${Head} [data-account-current=true]:hover::after`, {
  display: 'none',
});

// Why a switch did not happen: beside the rail, for a moment.
export const Failure = style({
  position: 'fixed',
  left: toRem(74),
  bottom: toRem(16),
  zIndex: 1000,
  maxWidth: toRem(320),
  padding: `${config.space.S200} ${config.space.S300}`,
  borderRadius: config.radii.R400,
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  boxShadow: `0 0 0 1px ${color.Surface.ContainerLine}, ${config.shadow.E200}`,
});
