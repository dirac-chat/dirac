/** The multiple of `step` nearest to `value`, or an end of the slider. */
export const sliderValue = (value: number, max: number, step: number): number => {
  if (value >= max) return max;
  // Rounded once more, as a sum of tenths leaves some dust.
  return Math.min(max, Number((Math.round(Math.max(value, 0) / step) * step).toFixed(2)));
};
