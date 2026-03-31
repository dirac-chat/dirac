import {
  AnimatedImageInspection,
  AnimatedThumbnailPrepResult,
} from '../utils/media/animatedThumbnailTypes';

export type AnimatedThumbnailWorkerRequest =
  | {
      type: 'start';
      jobId: string;
      file: Blob;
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
