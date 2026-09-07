import {
  AnimatedImageInspection,
  AnimatedThumbnailPrepResult,
} from '../utils/media/animatedThumbnailTypes';

export type AnimatedCompressOptions = {
  preserveAnimation?: boolean;
  maxLongEdge: number;
  quality: number;
};

export type AnimatedThumbnailWorkerRequest =
  | {
      type: 'start';
      jobId: string;
      file: Blob;
      // 'thumbnail' (default) drives the existing best-effort thumbnail ladder;
      // 'compress' re-encodes the original to a smaller animated WebP.
      mode?: 'thumbnail' | 'compress';
      compress?: AnimatedCompressOptions;
    }
  | {
      type: 'cancel';
      jobId: string;
    };

export type AnimatedThumbnailWorkerResponse =
  | {
      type: 'update';
      jobId: string;
      result: AnimatedThumbnailPrepResult;
      inspection?: AnimatedImageInspection;
    }
  | {
      type: 'complete';
      jobId: string;
      result: AnimatedThumbnailPrepResult;
      inspection?: AnimatedImageInspection;
    };
