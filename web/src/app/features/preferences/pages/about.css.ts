import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Brand = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S400,
  padding: `${toRem(10)} 0 ${config.space.S400}`,
});
export const Version = style({ userSelect: 'text' });
globalStyle(`${Version} a`, { color: color.Primary.Main });
export const Credits = style({ padding: `${toRem(12)} 0`, lineHeight: 1.6 });
globalStyle(`${Credits} a`, { color: color.Primary.Main });
