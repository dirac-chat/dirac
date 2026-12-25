// Shared types for the opt-in original-image compression and the unconditional
// geo-data stripping features. See docs/media.md, "Image compression on upload".

export type CompressionCategory = 'lossy' | 'lossless' | 'transparent' | 'animated';

export const COMPRESSION_CATEGORIES: CompressionCategory[] = [
  'lossy',
  'lossless',
  'transparent',
  'animated',
];

// Human-facing, format-agnostic names (animation & transparency are claimed
// first, so "Lossless" is unambiguously the opaque-static-lossless remainder).
export const CATEGORY_DISPLAY_NAME: Record<CompressionCategory, string> = {
  lossy: 'photos',
  lossless: 'screenshots and drawings',
  transparent: 'images with transparency',
  animated: 'animations',
};

export type CompressionQualityPreset = 'smaller' | 'balanced' | 'higher';

// Per-category heuristic configuration. `autoAboveMib === null` means ∞ (never
// auto-compress silently). Sizes are MiB to stay human-readable in storage.
export type CategoryThresholdSetting = {
  enabled: boolean;
  askAboveMib: number;
  autoAboveMib: number | null;
};

export type ImageCompressionSettings = {
  enabled: boolean; // master toggle
  quality: CompressionQualityPreset;
  resolutionRedFlag: boolean; // advanced: force Ask on absurd resolutions
  categories: Record<CompressionCategory, CategoryThresholdSetting>;
};

// Result of cheap, header-only inspection plus an alpha probe.
export type ImageClassification = {
  // The compression category, or null when the file is not a still/animated
  // raster image we handle, or is excluded from compression.
  category: CompressionCategory | null;
  // True when it *is* an image we recognize but must never offer compression
  // for (e.g. a PNG carrying tEXt/character-card chunks). Still geo-stripped.
  excluded: boolean;
  excludedReason?: string;
  mimeType: string;
  format: string;
  width?: number;
  height?: number;
  size: number;
  animated: boolean;
  frameCount?: number;
  hasAlpha: boolean;
  // True when a PNG carries a recognized character-card / AI-generation payload
  // text chunk (keyword-matched).
  hasPayloadChunk: boolean;
  // The distinct matched payload keywords (e.g. 'chara', 'parameters'), present
  // when hasPayloadChunk is true. Used for the dialog's "preserved" labels.
  payloadKeywords?: string[];
  // When true, compression must keep the PNG format and copy the payload text
  // chunks onto the result so the embedded data is not lost.
  preserveMetadata?: boolean;
};

// How a transparent image should be shrunk (dialog opt-ins beyond the default).
export type TransparentMode = 'png' | 'quantize' | 'webp';

export type CompressionOptions = {
  // Optional caller-specific size target; attachment defaults are unchanged.
  maxLongEdge?: number;
  preset: CompressionQualityPreset;
  resolutionRedFlag: boolean;
  // Transparent-only knobs (ignored for other categories).
  transparentMode?: TransparentMode;
  quantizeColors?: number;
};

// What was actually done to the bytes — surfaced in the dialog breakdown.
export type CompressionAction = {
  category: CompressionCategory;
  resizedFrom?: { width: number; height: number };
  resizedTo?: { width: number; height: number };
  formatFrom: string;
  formatTo: string;
  jpegQuality?: number;
  webpQuality?: number;
  quantizedColors?: number;
  orientationBaked?: boolean;
  // Payload keywords copied onto the result (character card / generation data).
  preservedMetadata?: string[];
};

export type CompressionResult = {
  blob: Blob;
  width: number;
  height: number;
  originalSize: number;
  action: CompressionAction;
};
