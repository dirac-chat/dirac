import { useState } from 'react';
import { toRem } from 'folds';

export type Widths = readonly [least: number, most: number];

const within = ([least, most]: Widths): string =>
  toRem(Math.round(least + Math.random() * (most - least)));

/** A width for each line, by chance and within its limits in pixels: the same at every drawing. */
export const useLineWidths = (limits: readonly Widths[]): string[] =>
  useState(() => limits.map(within))[0];
