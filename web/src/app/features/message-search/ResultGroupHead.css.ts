import { style } from '@vanilla-extract/css';
import { DefaultReset, config, toRem } from 'folds';

export const Head = style([
  DefaultReset,
  {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: config.space.S200,
    height: toRem(32),
  },
]);

export const Name = style({ minWidth: 0 });
/** At the other end, whatever room the name leaves. */
export const Action = style([DefaultReset, { flexShrink: 0, marginLeft: 'auto' }]);
