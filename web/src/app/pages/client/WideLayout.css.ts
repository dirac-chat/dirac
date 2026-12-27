import { globalStyle, style } from '@vanilla-extract/css';
import { CallStatus } from '../../features/call-status/styles.css';
import { diracColor } from '../../../colors.css';
import { lettingRunOn } from '../../styles/runningOn';

/*
 * Beside each other, the rail, the lists and the page reach down to the
 * window's edge, each in its own color, and keep their content clear of what
 * the system draws there (an iPad's home bar). A call's bar below them does
 * it in their place. On Android the root element keeps the whole edge clear.
 */
export const wideLayout = style({
  vars: { '--column-inset-bottom': 'var(--safe-area-bottom)' },
  selectors: {
    [`body[data-platform='android'] &, &:has(+ ${CallStatus})`]: {
      vars: { '--column-inset-bottom': '0px' },
    },
    ...lettingRunOn('var(--column-inset-bottom)'),
  },
});

globalStyle(`body:not([data-platform='android']) > #root:has(${wideLayout})`, {
  vars: { '--root-inset-bottom': '0px' },
});

globalStyle(`body:not([data-platform='android']) ${wideLayout} + ${CallStatus}`, {
  paddingBottom: `calc(var(--safe-area-bottom) + 6px)`,
});

export const wideRail = style({
  backgroundColor: diracColor.Rail,
  paddingBottom: 'var(--column-inset-bottom)',
});
