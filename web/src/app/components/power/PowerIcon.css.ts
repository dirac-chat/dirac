import { createVar, style, styleVariants } from '@vanilla-extract/css';
import { config } from 'folds';

const side = createVar();

/** As high as its size, and wider where the picture or the emoji is. */
const face = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  height: side,
  minWidth: side,
  fontSize: side,
  lineHeight: side,
  borderRadius: config.radii.R300,
  cursor: 'default',
});

const { X50, X100, X200, X300, X400, X500, X600 } = config.size;
export const Face = styleVariants(
  { 50: X50, 100: X100, 200: X200, 300: X300, 400: X400, 500: X500, 600: X600 },
  (size) => [face, { vars: { [side]: size } }]
);
