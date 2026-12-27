import { globalStyle, style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import { MOBILE_NAV_PEEK_PX } from '../../state/mobileNav';
import { lettingRunOn, showingWhatRunsOn } from '../../styles/runningOn';

/*
 * The menu and the page of the settings, as the client's own layout has the
 * lists and the room: beside each other, or on a phone in layers, the page
 * over the menu. The same elements either way (SettingsColumns.tsx).
 */

const column = style({ display: 'flex', minWidth: 0, minHeight: 0 });

export const Columns = style([column, { flexGrow: 1 }]);
export const MenuColumn = style([column, { flexShrink: 0 }]);
export const PageColumn = style([
  column,
  {
    flexGrow: 1,
    borderLeft: `${config.borderWidth.B300} solid ${color.Background.ContainerLine}`,
  },
]);
export const ColumnBody = style([column, { flexGrow: 1 }]);

export const Layers = style({
  position: 'relative',
  display: 'flex',
  flexGrow: 1,
  width: '100%',
  height: '100%',
  overflow: 'hidden',
  // A page slid aside reaches past the edge, and focus could scroll to it.
  '@supports': { '(overflow: clip)': { overflow: 'clip' } },
});
const layer = style({
  position: 'absolute',
  inset: 0,
  display: 'flex',
  flexDirection: 'column',
  // They reach under the system's bars, each in its own color.
  padding:
    'var(--safe-area-top) var(--safe-area-right) var(--safe-area-bottom) var(--safe-area-left)',
  selectors: lettingRunOn(),
});
export const MenuLayer = style([
  layer,
  {
    zIndex: 0,
    backgroundColor: color.Background.Container,
    selectors: { '&[data-has-page="true"]': { right: MOBILE_NAV_PEEK_PX } },
  },
]);
export const PageLayer = style([
  layer,
  {
    zIndex: 1,
    backgroundColor: color.Surface.Container,
    boxShadow: '-4px 0 16px rgba(0, 0, 0, 0.15)',
    willChange: 'transform',
    selectors: { '&[data-has-page="false"]': { visibility: 'hidden' } },
  },
]);
export const LayerBody = style({
  display: 'flex',
  flexDirection: 'column',
  flexGrow: 1,
  minHeight: 0,
  overflow: 'hidden',
  selectors: showingWhatRunsOn,
});
/** The menu has a column's width of its own, and a phone's in its layer. */
globalStyle(`${MenuLayer} ${LayerBody} > *`, {
  width: '100% !important' as '100%',
  maxWidth: 'none',
  flexGrow: '1 !important' as '1',
  // Not higher than the layer: on a low screen the list in it scrolls.
  flexShrink: '1 !important' as '1',
  minHeight: 0,
});
