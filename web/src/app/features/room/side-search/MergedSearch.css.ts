import { style } from '@vanilla-extract/css';
import { DefaultReset, FocusOutline, color, config, toRem } from 'folds';

/** A spinner's place in a search's status line, the same width shown or not. */
export const SearchStatusSlot = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  width: toRem(16),
  height: toRem(16),
});

/** A quiet note above search results, with what to do about it. */
export const SearchNotice = style({
  padding: `${config.space.S200} ${config.space.S300}`,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});

export const SearchNoticeIcon = style({
  flexShrink: 0,
  // On the first line of the text beside it.
  marginTop: toRem(2),
  opacity: config.opacity.P400,
});

/** The notice's action: underlined text at the end of the note, as elsewhere. */
export const SearchNoticeAction = style([
  DefaultReset,
  FocusOutline,
  {
    display: 'inline',
    color: color.SurfaceVariant.OnContainer,
    background: 'none',
    cursor: 'pointer',
    font: 'inherit',
    fontWeight: 500,
    textDecoration: 'underline',
    whiteSpace: 'nowrap',
    borderRadius: config.radii.R300,
  },
]);
