import { keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

const rise = keyframes({ from: { transform: 'translateY(100%)' } });

/** Takes no room, so that the messages stay where they are. */
export const Place = style({ position: 'relative' });

export const Line = style({
  position: 'absolute',
  insetInline: 0,
  bottom: 0,
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S400,
  width: '100%',
  padding: `0 ${config.space.S500}`,
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  animation: `${rise} 100ms ease-in-out`,
});

export const People = style({
  display: 'flex',
  alignItems: 'center',
  flexGrow: 1,
  minWidth: 0,
  gap: config.space.S200,
});

export const Words = style({ flexGrow: 1, minWidth: 0 });

export const Faces = style({ display: 'flex', flexShrink: 0 });

export const Face = style({
  selectors: { '& + &': { marginLeft: toRem(-4) } },
});
