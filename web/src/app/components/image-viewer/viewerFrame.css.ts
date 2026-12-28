import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

// Non-standard and absent from csstype: spread, so that it is taken all the same.
const notDraggedOut = { WebkitUserDrag: 'none' } as const;

export const Viewer = style([DefaultReset, { height: '100%' }]);

/** What is under the bar: the picture, and what is told of it. */
export const BelowBar = style([
  DefaultReset,
  {
    minHeight: 0,
    overflow: 'hidden',
    backgroundColor: color.Background.Container,
    color: color.Background.OnContainer,
  },
]);

/** The bar in one row, with words on its buttons. */
export const WideBar = style({
  flexShrink: 0,
  gap: config.space.S200,
  padding: `0 ${config.space.S200}`,
  borderBottomWidth: config.borderWidth.B300,
});

/** Takes the room that the buttons leave. */
export const Name = style({ display: 'flex', flexGrow: 1, minWidth: 0 });

/** The bar of icons alone. What does not fit in its row goes below. */
export const CompactBar = style([
  WideBar,
  {
    containerType: 'inline-size',
    flexWrap: 'wrap',
    height: 'auto',
    minHeight: toRem(54),
  },
]);

const group = style({ display: 'flex', alignItems: 'center', gap: config.space.S200 });

/** The two at the sides are as wide as each other, as long as their buttons fit. */
export const StartGroup = style([group, { flex: '1 1 0', minWidth: 'max-content' }]);
export const EndGroup = style([StartGroup, { justifyContent: 'flex-end' }]);

export const ZoomGroup = style([
  group,
  {
    flexShrink: 0,
    justifyContent: 'center',
    '@container': {
      '(width <= 20rem)': {
        order: 1,
        flexBasis: '100%',
        paddingBottom: config.space.S200,
      },
    },
  },
]);

export const Picture = style([
  DefaultReset,
  {
    maxWidth: '100%',
    maxHeight: '100%',
    objectFit: 'contain',
    // Seen through what is clear in it.
    backgroundColor: color.Surface.Container,
    userSelect: 'none',
    WebkitUserSelect: 'none',
    ...notDraggedOut,
    transition: 'transform 100ms linear',
  },
]);

export const AtOnce = style({ transition: 'none' });
