import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config } from 'folds';

export const IdBeside = style([
  DefaultReset,
  {
    display: 'inline-flex',
    minWidth: 0,
    maxWidth: '100%',
    whiteSpace: 'nowrap',
    // As quiet beside a colored name and in what somebody does.
    color: color.Surface.OnContainer,
    fontStyle: 'normal',
    fontWeight: config.fontWeight.W400,
    textAlign: 'left',
  },
]);

export const Start = style({ overflow: 'hidden', textOverflow: 'ellipsis' });
export const End = style({ flexShrink: 0 });
