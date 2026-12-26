import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

export const UploadBoardBase = style([
  DefaultReset,
  {
    position: 'relative',
    pointerEvents: 'none',
  },
]);

export const UploadBoardContainer = style([
  DefaultReset,
  {
    position: 'absolute',
    bottom: config.space.S200,
    left: 0,
    right: 0,
    zIndex: config.zIndex.Max,
  },
]);

// The board floats over the timeline from the top of the composer, so its
// ceiling is expressed as a share of the timeline's own height (published as
// `--room-timeline-height` by RoomView): it can grow on tall viewports but never
// reaches up under the room header. The fixed floor is the pre-existing cap and
// wins on small viewports, where the share comes out below it — so nothing
// changes there.
const UPLOAD_BOARD_FLOOR_PX = 450;
const UPLOAD_BOARD_TIMELINE_SHARE = 0.6;
const UPLOAD_BOARD_WANTED = `max(${toRem(
  UPLOAD_BOARD_FLOOR_PX
)}, calc(var(--room-timeline-height, 0px) * ${UPLOAD_BOARD_TIMELINE_SHARE}))`;
// Above a keyboard, or above the cards of messages that wait, there can be less
// room than the floor: then it ends with the timeline, and what is in it scrolls.
const UPLOAD_BOARD_ROOM = `max(${toRem(160)}, calc(var(--room-timeline-height, 100vh) - ${
  config.space.S200
}))`;

export const UploadBoard = style({
  maxWidth: toRem(400),
  width: '100%',
  maxHeight: `min(${UPLOAD_BOARD_WANTED}, ${UPLOAD_BOARD_ROOM})`,
  height: '100%',
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  borderRadius: config.radii.R400,
  boxShadow: config.shadow.E200,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  overflow: 'hidden',
  pointerEvents: 'all',
});

export const UploadBoardHeaderContent = style({
  height: '100%',
  padding: `0 ${config.space.S200}`,
});

export const UploadBoardContent = style({
  padding: config.space.S200,
  paddingRight: 0,
  // Symmetric with the top: the reorder drop indicator is drawn in the gap
  // outside the card (see `UploadCardReorderTarget`), so a drop below the last
  // card needs this much room or the line falls into the scroll container's
  // clipped overflow.
  paddingBottom: config.space.S200,
});
