import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

// --- A line across the timeline

const Line = style([
  DefaultReset,
  { display: 'flex', alignItems: 'center', gap: config.space.S100 },
]);
// Its rules take the color from it.
export const PlainLine = style([Line, { borderColor: color.Surface.ContainerLine }]);
export const NewLine = style([Line, { borderColor: color.Success.Main }]);
export const Rule = style({ flex: '1 1 0' });

/** Around entries: the room above the first one is within it, and counts where it is measured. */
export const Around = style({ display: 'flow-root' });

/** The words in the middle of a line. */
export const Label = style([
  DefaultReset,
  {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    height: toRem(20),
    padding: `0 ${config.space.S200}`,
    borderRadius: config.radii.R300,
  },
]);
export const NewLabel = style({
  backgroundColor: color.Success.Main,
  color: color.Success.OnMain,
});

// --- Buttons over the timeline

const Float = style([
  DefaultReset,
  {
    position: 'absolute',
    left: '50%',
    zIndex: 1,
    display: 'flex',
    gap: config.space.S200,
    width: 'max-content',
    transform: 'translateX(-50%)',
  },
]);
export const FloatAtTop = style([Float, { top: config.space.S400 }]);
export const FloatAtBottom = style([Float, { bottom: config.space.S400 }]);

// --- In a row

export const BelowWords = style({ marginTop: config.space.S200 });

/** The count stays whole; what the newest reply says is cut. */
export const ThreadChip = style([BelowWords, { maxWidth: '100%' }]);
export const ThreadCount = style({ flexShrink: 0 });

export const EarlierText = style({
  marginBottom: toRem(2),
  color: 'var(--color-text-300, gray)',
  textDecoration: 'line-through',
  opacity: 0.6,
});
