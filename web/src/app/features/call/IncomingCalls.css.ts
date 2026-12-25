import { style } from '@vanilla-extract/css';
import { color, config, DefaultReset, toRem } from 'folds';

export const IncomingCalls = style([
  DefaultReset,
  {
    position: 'fixed',
    top: `calc(var(--window-inset-top) + ${config.space.S400})`,
    right: `calc(var(--safe-area-right) + ${config.space.S400})`,
    left: `calc(var(--safe-area-left) + ${config.space.S400})`,
    marginLeft: 'auto',
    maxWidth: toRem(380),
    zIndex: 1000,
    // Every ring can be reached, however many there are.
    maxHeight: `calc(100% - var(--window-inset-top) - 2 * ${config.space.S400})`,
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: config.space.S200,
    selectors: { '&:empty': { display: 'none' } },
  },
]);

/** The rings of one account. */
export const Rings = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
});

export const IncomingCall = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S300,
  padding: config.space.S300,
  borderRadius: config.radii.R400,
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  boxShadow: config.shadow.E400,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
});
