// All tunable numbers for the compression feature live here (see
// "Compression defaults" in docs/media.md). Keeping them in one place avoids drift.

import {
  CategoryThresholdSetting,
  CompressionCategory,
  CompressionQualityPreset,
  ImageCompressionSettings,
} from './types';

export { COMPRESSION_CATEGORIES } from './types';

export const MIB = 1024 * 1024;
export const KIB = 1024;

export const mibToBytes = (mib: number): number => mib * MIB;

// Per-category Ask thresholds (MiB) and the seed used only to pre-fill the
// dialog's "always over X" control. Stored autoAbove default is ∞ (null).
export const CATEGORY_ASK_DEFAULT_MIB: Record<CompressionCategory, number> = {
  lossy: 4,
  lossless: 3.5,
  transparent: 6,
  animated: 2,
};

export const CATEGORY_AUTO_SEED_MIB: Record<CompressionCategory, number> = {
  lossy: 8,
  lossless: 8,
  transparent: 8,
  animated: 6,
};

// Gain-gate: keep the original unless the result is meaningfully smaller, so we
// never nag about already-optimized files. Both conditions must hold.
export const GAIN_GATE_MIN_RATIO = 0.2; // ≥20% smaller
export const GAIN_GATE_MIN_BYTES = 512 * KIB; // AND saves ≥512 KiB

// Resolution red flag — forces the Ask path regardless of byte size.
export const RED_FLAG_LONG_EDGE = 8000;
export const RED_FLAG_TOTAL_PIXELS = 24_000_000;

// Downscale-during-compression targets.
export const JPEG_DOWNSCALE_LONG_EDGE = 4096; // only if long edge exceeds this
export const TRANSPARENT_TARGET_LONG_EDGE = 2560; // primary lever; also the floor
// Animations keep full frame rate; only the longest side is capped (and only
// when it exceeds this), so an oversized animation's raw frames fit the WebP
// encoder's 2 GiB wasm heap. Most animations are at or under this and untouched.
export const ANIMATED_COMPRESS_MAX_LONG_EDGE = 1600;

// Quality presets — a single user knob that shifts every bucket together.
export const QUALITY_PRESETS: Record<
  CompressionQualityPreset,
  { lossyJpeg: number; losslessJpeg: number; animatedWebp: number }
> = {
  smaller: { lossyJpeg: 72, losslessJpeg: 84, animatedWebp: 70 },
  balanced: { lossyJpeg: 80, losslessJpeg: 90, animatedWebp: 78 },
  higher: { lossyJpeg: 88, losslessJpeg: 94, animatedWebp: 85 },
};

// Transparent quantization (dialog opt-in, not the preset).
export const TRANSPARENT_QUANTIZE_DEFAULT_COLORS = 256;

export const createDefaultCategorySetting = (
  category: CompressionCategory
): CategoryThresholdSetting => ({
  enabled: true,
  askAboveMib: CATEGORY_ASK_DEFAULT_MIB[category],
  autoAboveMib: null,
});

export const DEFAULT_IMAGE_COMPRESSION_SETTINGS: ImageCompressionSettings = {
  enabled: true,
  quality: 'balanced',
  resolutionRedFlag: true,
  categories: {
    lossy: createDefaultCategorySetting('lossy'),
    lossless: createDefaultCategorySetting('lossless'),
    transparent: createDefaultCategorySetting('transparent'),
    animated: createDefaultCategorySetting('animated'),
  },
};
