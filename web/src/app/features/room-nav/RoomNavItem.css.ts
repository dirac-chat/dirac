import { style } from '@vanilla-extract/css';
import { config } from 'folds';

/** The picture of a row that is held by it: it stands beside the link. */
export const Handle = style({
  display: 'flex',
  alignSelf: 'center',
  flexShrink: 0,
  margin: `0 ${config.space.S200}`,
  cursor: 'grab',
});

/** The words of a row that begin beside its handle. */
export const AfterHandle = style({ paddingLeft: 0 });

/** The words of a row that end where its options begin. */
export const BeforeOptions = style({ paddingRight: config.space.S100 });

/** In a line: too long for the row, it is cut off at its start. */
const line = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  minWidth: 0,
  overflow: 'hidden',
} as const;

/** The call of a room: some of the faces in it, and how many there are. */
export const Call = style({ ...line, gap: config.space.S100, whiteSpace: 'nowrap' });

export const Faces = style(line);
