export type AnimatedImageFormat = 'gif' | 'apng' | 'webp' | 'unknown';

export type AnimatedThumbnailPrepStatus =
  | 'idle'
  | 'queued'
  | 'detecting'
  | 'generating'
  | 'success'
  | 'failed'
  | 'cancelled';

export type AnimatedThumbnailDecoder =
  | 'image-decoder'
  | 'gifuct-js'
  | 'upng-js'
  | 'wasm-webp';

export type AnimatedImageInspection = {
  format: AnimatedImageFormat;
  mimeType?: string;
  animated: boolean;
  width?: number;
  height?: number;
  size: number;
  frameCount?: number;
  loopCount?: number;
  pathologicallyLarge: boolean;
};

export type AnimatedThumbnailPrepResult = {
  status: AnimatedThumbnailPrepStatus;
  startedAt?: number;
  updatedAt?: number;
  progress?: number;
  blob?: Blob;
  mimeType?: 'image/webp';
  width?: number;
  height?: number;
  size?: number;
  reason?: string;
  attempted?: boolean;
  decoder?: AnimatedThumbnailDecoder;
  loopCount?: number;
};
