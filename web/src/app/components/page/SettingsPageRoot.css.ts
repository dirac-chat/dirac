import { style } from '@vanilla-extract/css';
import { color } from 'folds';
import { MOBILE_NAV_PEEK_PX } from '../../state/mobileNav';

/**
 * Mobile layered layout for a settings surface.
 *
 *   settingsLayoutRoot (relative, overflow hidden, fills the modal)
 *     settingsMenuLayer (absolute, z-0, the settings menu — always present)
 *     settingsPageLayer (absolute, z-1, the active page — slides in from right)
 */
export const settingsLayoutRoot = style({
  position: 'relative',
  width: '100%',
  height: '100%',
  overflow: 'hidden',
  display: 'flex',
  flexGrow: 1,
});

export const settingsMenuLayer = style({
  position: 'absolute',
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  zIndex: 0,
  display: 'flex',
  flexDirection: 'column',
  backgroundColor: color.Background.Container,
  selectors: {
    '&[data-has-page="true"]': { right: MOBILE_NAV_PEEK_PX },
  },
});

export const settingsPageLayer = style({
  position: 'absolute',
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  zIndex: 1,
  display: 'flex',
  flexDirection: 'column',
  backgroundColor: color.Surface.Container,
  willChange: 'transform',
  transform: 'translateX(100%)',
  transition: 'transform 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
  boxShadow: '-4px 0 16px rgba(0, 0, 0, 0.15)',
  selectors: {
    '&[data-has-page="false"]': { visibility: 'hidden' },
  },
});

export const settingsPageBody = style({
  display: 'flex',
  flexDirection: 'column',
  flexGrow: 1,
  minHeight: 0,
  overflow: 'hidden',
});
