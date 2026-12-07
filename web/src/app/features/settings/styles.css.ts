import { style } from '@vanilla-extract/css';
import { config } from 'folds';

// The settings rows' shape is shared by every settings page.
export { SettingRow as SequenceCardStyle } from '../../styles/SettingRows.css';

export const SettingsPageContent = style({
  paddingBottom: config.space.S400,
});
