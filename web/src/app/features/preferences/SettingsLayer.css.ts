import { globalStyle, style } from '@vanilla-extract/css';
import { color } from 'folds';
import { settingsMenuLayer, settingsPageLayer } from '../../components/page/SettingsPageRoot.css';
import { PAGE_PLACE } from '../../pages/client/MobileLayout.css';

const layer = style({
  display: 'flex',
  outline: 'none',
  backgroundColor: color.Background.Container,
});

/** In the window beside the rail: over the page, which stays as it is under it. */
export const Beside = style([
  layer,
  { position: 'relative', gridArea: PAGE_PLACE, zIndex: 1, minWidth: 0, minHeight: 0 },
]);

/**
 * On a phone: over the rail and the lists too. It reaches under the system's
 * bars, and the menu and the page keep clear of them, each in its own color.
 */
export const Whole = style([layer, { position: 'absolute', inset: 0, zIndex: 3 }]);
const CLEAR =
  'var(--safe-area-top) var(--safe-area-right) var(--safe-area-bottom) var(--safe-area-left)';
globalStyle(`${Whole} ${settingsMenuLayer}`, { padding: CLEAR });
globalStyle(`${Whole} ${settingsPageLayer}`, { padding: CLEAR });
