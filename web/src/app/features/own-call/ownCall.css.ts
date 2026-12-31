import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

/**
 * A phone on its side: the buttons stand beside the call. On a tablet, whose keyboard makes the
 * call as low beside its chat, they stay where they are.
 */
const PHONE = 'phone-call';
const SIDEWAYS = `${PHONE} (max-height: 480px) and (min-width: 420px)`;

/** The people need this of the height: a face with its name, and the space above it. */
export const PEOPLE = 56 + 8;
/** Too low for them. */
const TOO_LOW = `(max-height: ${(PEOPLE - 0.5) / 16}rem)`;

export const Call = style({
  width: '100%',
  minWidth: 0,
  containerType: 'size',
});
export const OnPhone = style({ containerName: PHONE });

export const Body = style({
  display: 'flex',
  flexDirection: 'column',
  width: '100%',
  height: '100%',
  '@container': { [SIDEWAYS]: { flexDirection: 'row' } },
});

/** The people, and over the buttons what there is to say of the call. */
export const Upper = style({
  position: 'relative',
  flexGrow: 1,
  minWidth: 0,
  minHeight: 0,
  display: 'flex',
  flexDirection: 'column',
});

/** Where the tiles are: the page is open here, and the pictures lie under it. */
export const Stage = style({
  position: 'relative',
  flexGrow: 1,
  minWidth: 0,
  minHeight: 0,
  overflowX: 'hidden',
  overflowY: 'auto',
  scrollbarWidth: 'none',
  margin: `${config.space.S200} ${config.space.S200} 0`,
  '@container': {
    [TOO_LOW]: { display: 'none' },
    [SIDEWAYS]: { margin: `${config.space.S200} 0 ${config.space.S200} ${config.space.S200}` },
  },
});

/** Around the stage, which gives way before what there is to say. */
export const People = style({
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 0',
  minHeight: 0,
  containerType: 'size',
});
export const Notices = style({ flexShrink: 0 });

/** In place of the people: that the call is on its way, or what became of it. */
export const Message = style({
  flexShrink: 0,
  margin: 'auto 0',
  padding: config.space.S200,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: config.space.S300,
});

export const TILE_RADIUS = 12;
export const SMALL_RADIUS = 8;

export const Tile = style({
  position: 'absolute',
  overflow: 'hidden',
  borderRadius: TILE_RADIUS,
  color: color.SurfaceVariant.OnContainer,
  containerType: 'size',
});
export const Small = style({
  zIndex: 1,
  borderRadius: SMALL_RADIUS,
  boxShadow: `0 0 0 ${toRem(2)} ${color.Surface.Container}, ${color.Other.Shadow} 0 ${toRem(
    4
  )} ${toRem(16)}`,
});
/** In place of a picture that is not there. */
export const Covered = style({
  position: 'absolute',
  inset: 0,
  backgroundColor: color.SurfaceVariant.Container,
});
export const Speaks = style({
  '::after': {
    content: '',
    position: 'absolute',
    inset: 0,
    borderRadius: 'inherit',
    boxShadow: `inset 0 0 0 ${toRem(3)} ${color.Success.Main}`,
    pointerEvents: 'none',
  },
});

/** All of a tile, to be pressed. */
export const Press = style([
  DefaultReset,
  {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    background: 'none',
    borderRadius: 'inherit',
    cursor: 'pointer',
    ':focus-visible': { outline: `${toRem(2)} solid ${color.Primary.Main}`, outlineOffset: -2 },
  },
]);

export const Middle = style({
  position: 'absolute',
  inset: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexDirection: 'column',
  gap: config.space.S300,
});
/** The picture of somebody without a camera: as large as the tile lets it be, over their name. */
export const Face = style({
  width: `min(${toRem(96)}, 45cqmin)`,
  height: `min(${toRem(96)}, 45cqmin)`,
  '@container': { '(max-height: 160px)': { marginBottom: '16cqh' } },
});
export const Nobody = style({ width: '50%', height: '50%' });

/** Beside a shared screen a tile can be this low: the hand then still ends above the name. */
const LOW = '(max-height: 72px)';

/** On a picture whatever its colors: white on a dark ground, in both themes. */
const onPicture = { backgroundColor: 'rgba(0, 0, 0, 0.6)', color: '#fff' };

export const Name = style({
  position: 'absolute',
  left: config.space.S200,
  bottom: config.space.S200,
  maxWidth: `calc(100% - ${toRem(16)})`,
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  padding: `${toRem(2)} ${config.space.S200}`,
  borderRadius: config.radii.Pill,
  pointerEvents: 'none',
  ...onPicture,
  '@container': { [LOW]: { bottom: toRem(2) } },
});
/** Beside the button in the other corner. */
export const NameBeside = style({ maxWidth: `calc(100% - ${toRem(60)})` });
export const Hand = style({
  position: 'absolute',
  top: config.space.S200,
  left: config.space.S200,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: config.space.S100,
  minWidth: toRem(28),
  height: toRem(28),
  padding: `0 ${toRem(6)}`,
  borderRadius: config.radii.Pill,
  backgroundColor: color.Warning.Main,
  color: color.Warning.OnMain,
  pointerEvents: 'none',
  '@container': {
    [LOW]: { top: toRem(2), minWidth: toRem(18), height: toRem(18), padding: `0 ${toRem(3)}` },
  },
});
export const Emoji = style({
  fontSize: toRem(18),
  lineHeight: 1,
  '@container': { [LOW]: { fontSize: toRem(12) } },
});
export const Reaction = style({
  position: 'absolute',
  top: config.space.S100,
  right: config.space.S200,
  fontSize: toRem(32),
  lineHeight: 1.2,
  pointerEvents: 'none',
});
export const Flip = style([
  DefaultReset,
  {
    position: 'absolute',
    right: config.space.S200,
    bottom: config.space.S200,
    width: toRem(36),
    height: toRem(36),
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: config.radii.Pill,
    cursor: 'pointer',
    ...onPicture,
  },
]);

/** Over the people, so that none of them moves for it. */
export const Notice = style({
  position: 'absolute',
  zIndex: 2,
  top: config.space.S500,
  left: '50%',
  transform: 'translateX(-50%)',
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  padding: `${config.space.S200} ${config.space.S400}`,
  borderRadius: config.radii.Pill,
  whiteSpace: 'nowrap',
  backgroundColor: color.Warning.Container,
  color: color.Warning.OnContainer,
  pointerEvents: 'none',
});

export const Foot = style({
  flexShrink: 0,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: config.space.S200,
  padding: `${config.space.S300} ${config.space.S200}`,
  '@container': { [SIDEWAYS]: { padding: config.space.S200, maxWidth: toRem(160) } },
});
export const Strip = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S100,
  padding: config.space.S200,
  width: '100%',
  maxWidth: toRem(480),
  '@container': {
    [SIDEWAYS]: { flexDirection: 'column', width: 'auto', flexGrow: 1, minHeight: 0, gap: 0 },
  },
});

export const Reactions = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(7, minmax(0, 1fr))',
  justifyItems: 'center',
  rowGap: config.space.S100,
  // Of the window: a menu beside its button is as wide as what is in it.
  minWidth: `min(calc(100vw - ${toRem(32)}), ${toRem(308)})`,
  padding: `${config.space.S100} 0 ${config.space.S200}`,
});
export const React = style([
  DefaultReset,
  {
    width: '100%',
    maxWidth: toRem(44),
    height: toRem(44),
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: toRem(24),
    borderRadius: config.radii.R400,
    backgroundColor: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
    selectors: {
      '&[aria-pressed=true]': { backgroundColor: color.Warning.Container },
      '&:hover, &:focus-visible': { backgroundColor: color.SurfaceVariant.ContainerHover },
    },
  },
]);
export const RaiseHand = style([React, { backgroundColor: color.SurfaceVariant.Container }]);

/** What a menu has that is more than names to press. */
export const Rows = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S400,
  minWidth: `min(100%, ${toRem(260)})`,
  padding: `${config.space.S200} ${config.space.S300}`,
});
