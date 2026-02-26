import { keyframes, style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { DefaultReset, color, config, toRem } from 'folds';

export const RoomViewFollowingPlaceholder = style([
  DefaultReset,
  {
    height: toRem(28),
  },
]);

export const RoomViewFollowing = recipe({
  base: [
    DefaultReset,
    {
      minHeight: toRem(28),
      padding: `0 ${config.space.S400}`,
      width: '100%',
      backgroundColor: color.Surface.Container,
      color: color.Surface.OnContainer,
      outline: 'none',
    },
  ],
  variants: {
    clickable: {
      true: {
        cursor: 'pointer',
        selectors: {
          '&:hover, &:focus-visible': {
            color: color.Primary.Main,
          },
          '&:active': {
            color: color.Primary.Main,
          },
        },
      },
    },
    avatarStack: {
      true: {
        padding: `0 ${config.space.S300}`,
      },
    },
  },
});

const readerAvatarEnter = keyframes({
  '0%': {
    opacity: 0,
    transform: 'translateX(35%) scale(0.82)',
  },
  '100%': {
    opacity: 1,
    transform: 'translateX(0) scale(1)',
  },
});

export const ReadersAvatarStack = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  minWidth: 0,
});

export const ReaderAvatar = style({
  position: 'relative',
  marginInlineStart: `-${toRem(6)}`,
  border: `${toRem(1.5)} solid ${color.Surface.Container}`,
  animation: `${readerAvatarEnter} 180ms ease`,
  transition: 'transform 180ms ease, opacity 180ms ease',
  selectors: {
    '&:first-child': {
      marginInlineStart: 0,
    },
  },
});
