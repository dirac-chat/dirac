import { style } from '@vanilla-extract/css';

// On a phone a control that does not fit beside its text wraps below it, so
// the title and description keep most of the width instead of being squeezed
// into a narrow column. A switch still fits beside its text.
// The width is MOBILE_BREAKPOINT of useScreenSize, where Settings become the phone layout.
const phone = '(max-width: 750px)';

export const SettingTileRow = style({
  '@media': { [phone]: { flexWrap: 'wrap' } },
});

export const SettingTileText = style({
  '@media': { [phone]: { flexBasis: '60%', minWidth: 0 } },
});

export const SettingTileAfter = style({
  '@media': { [phone]: { maxWidth: '100%', minWidth: 0 } },
});
