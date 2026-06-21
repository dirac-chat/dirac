// Pure decision logic: classification + settings → which of the three zones a
// file lands in, plus the gain-gate and the dialog's "always over X" seed.

import {
  CATEGORY_AUTO_SEED_MIB,
  GAIN_GATE_MIN_BYTES,
  GAIN_GATE_MIN_RATIO,
  MIB,
  RED_FLAG_LONG_EDGE,
  RED_FLAG_TOTAL_PIXELS,
  mibToBytes,
} from './constants';
import { CompressionCategory, ImageClassification, ImageCompressionSettings } from './types';

export type CompressionZone = 'skip' | 'ask' | 'auto';

export type CompressionDecision = {
  zone: CompressionZone;
  category: CompressionCategory | null;
  redFlag: boolean;
};

const isRedFlag = (classification: ImageClassification): boolean => {
  const { width, height } = classification;
  if (!width || !height) return false;
  return Math.max(width, height) > RED_FLAG_LONG_EDGE || width * height > RED_FLAG_TOTAL_PIXELS;
};

export const evaluateCompression = (
  classification: ImageClassification,
  settings: ImageCompressionSettings
): CompressionDecision => {
  const { category } = classification;
  if (!settings.enabled || category === null || classification.excluded) {
    return { zone: 'skip', category, redFlag: false };
  }

  const cat = settings.categories[category];
  if (!cat.enabled) {
    return { zone: 'skip', category, redFlag: false };
  }

  const redFlag = settings.resolutionRedFlag && isRedFlag(classification);
  const { size } = classification;
  const askBytes = mibToBytes(cat.askAboveMib);
  const autoBytes = cat.autoAboveMib === null ? Infinity : mibToBytes(cat.autoAboveMib);

  if (size >= autoBytes) {
    return { zone: 'auto', category, redFlag };
  }
  if (redFlag || size >= askBytes) {
    return { zone: 'ask', category, redFlag };
  }
  return { zone: 'skip', category, redFlag };
};

// Result must be ≥20% smaller AND save ≥512 KiB — otherwise keep the original.
export const passesGainGate = (originalSize: number, resultSize: number): boolean =>
  resultSize <= originalSize * (1 - GAIN_GATE_MIN_RATIO) &&
  originalSize - resultSize >= GAIN_GATE_MIN_BYTES;

const roundOneDecimal = (value: number): number => Math.round(value * 10) / 10;

// Pre-fill for the dialog's "always compress over X" control: a sensible seed,
// clamped strictly below the current item so choosing it lands this image in
// the auto-zone.
export const autoLimitSeedMib = (category: CompressionCategory, sizeBytes: number): number => {
  const sizeMib = sizeBytes / MIB;
  const clamped = Math.max(0.1, roundOneDecimal(sizeMib * 0.95));
  return Math.min(CATEGORY_AUTO_SEED_MIB[category], clamped);
};
