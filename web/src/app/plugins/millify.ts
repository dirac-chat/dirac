const UNITS = ['', 'K', 'M', 'B', 'T', 'P', 'E'];

export type MillifyOptions = {
  precision?: number;
};

export const millify = (count: number, options?: MillifyOptions): string => {
  const precision = options?.precision ?? 1;
  const sign = count < 0 ? '-' : '';
  let value = Math.abs(count);
  let unitIndex = 0;

  while (value >= 1000 && unitIndex < UNITS.length - 1) {
    value /= 1000;
    unitIndex += 1;
  }

  const factor = 10 ** precision;
  let rounded = Math.round(value * factor) / factor;
  if (rounded >= 1000 && unitIndex < UNITS.length - 1) {
    rounded = Math.round((rounded / 1000) * factor) / factor;
    unitIndex += 1;
  }

  return `${sign}${Number(rounded.toFixed(precision))}${UNITS[unitIndex]}`;
};
