import { keyframes, style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

export const Strip = style([
  DefaultReset,
  {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '100%',
    height: toRem(28),
    padding: `0 ${config.space.S300}`,
    backgroundColor: color.Surface.Container,
    color: color.Surface.OnContainer,
  },
]);

export const Opens = style({
  cursor: 'pointer',
  outline: 'none',
  selectors: { '&:hover, &:focus-visible': { color: color.Primary.Main } },
});

const enter = keyframes({
  from: { transform: 'translateX(35%) scale(0.82)', opacity: 0 },
});

/** The first lies on top of the one after it. */
export const Face = style({
  border: `${toRem(1.5)} solid ${color.Surface.Container}`,
  animation: `${enter} 180ms ease-out`,
  selectors: { '& + &': { marginLeft: toRem(-6) } },
});
