import type { Mentions } from '../../../types/matrix/events';
import type {
  AnimatedImageInspection,
  AnimatedThumbnailPrepResult,
} from '../../utils/media/animatedThumbnailTypes';
import type {
  CompressionAction,
  CompressionCategory,
  ImageClassification,
  TransparentMode,
} from '../../utils/media/compression/types';

export type TUploadMetadata = { markedAsSpoiler: boolean };

/** The words sent with files. */
export type TUploadCaption = {
  body: string;
  /** Only when it says more than `body`. */
  formattedBody?: string;
  mentions?: Mentions;
};

export type TUploadCompressionStatus = 'pending' | 'compressing' | 'ready' | 'failed';

/** What compressing did, or may do, to a picture. */
export type TUploadCompression = {
  classification: ImageClassification;
  category: CompressionCategory;
  zone: 'ask' | 'auto';
  status: TUploadCompressionStatus;
  /** It may not be sent yet: it is worked on, or the person is asked. */
  held: boolean;
  /** Which of the two the item's `file` is. */
  variant: 'original' | 'compressed';
  originalBlob: File;
  compressedBlob?: File;
  originalSize: number;
  compressedSize?: number;
  action?: CompressionAction;
  /** Whether it saves enough to be worth it. */
  gainOk?: boolean;
  undoable: boolean;
  failedReason?: string;
  transparentMode?: TransparentMode;
};

/** A file that waits on the board. */
export type TUploadItem = {
  /** Stays the same when the file is compressed. */
  id: string;
  file: File | Blob;
  originalFile: File | Blob;
  metadata: TUploadMetadata;
  /** What was found out about a picture that may move, and the small one made of it. */
  animatedImage?: AnimatedImageInspection;
  animatedThumbnail: AnimatedThumbnailPrepResult;
  compression?: TUploadCompression;
};
