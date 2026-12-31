import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const LiveChipText = style({
  color: color.Critical.Main,
});

/**
 * A call's bar and what is said above it, below the whole layout. The layouts have it keep clear of
 * the window's edges in their place (`WideLayout.css.ts`, `MobileLayout.css.ts`).
 */
export const CallFoot = style({
  display: 'flex',
  flexDirection: 'column',
  flexShrink: 0,
  backgroundColor: color.Background.Container,
  color: color.Background.OnContainer,
});

/** The same over the open list of rooms, for a call whose room is under the list. */
export const OverList = style({ position: 'fixed', right: 0, bottom: 0, left: 0, zIndex: 2 });

export const CallStatus = style([
  {
    padding: `${toRem(6)} ${config.space.S200}`,
    borderTop: `${config.borderWidth.B300} solid ${color.Background.ContainerLine}`,
  },
]);

export const ControlDivider = style({
  height: toRem(16),
});

export const SpeakerAvatarOutline = style({
  boxShadow: `0 0 0 ${config.borderWidth.B600} ${color.Success.Main}`,
});
