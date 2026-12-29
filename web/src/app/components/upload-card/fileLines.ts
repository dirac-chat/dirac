import type { TUploadItem } from '../../state/room/roomInputDrafts';
import { isRunningAnimatedThumbnailPrep } from '../../utils/media/animatedThumbnailPolicy';

type SayBytes = (size: number) => string;

/** What compressing did to a file, and what the button beside it does. */
export type CompressionLine = {
  action: string;
  words: string;
};

/** What a card says of its file, each line only when it applies. */
export type FileLines = {
  size?: string;
  /** What is waited for. */
  waiting?: string;
  compression?: CompressionLine;
  canCompressToSend: boolean;
  isAnimating: boolean;
  tooLarge?: { size: string; limit: string; cannotCompress: boolean };
};

const isHeic = ({ compression }: TUploadItem): boolean =>
  compression?.classification.format === 'heic';

const waitingFor = (item: TUploadItem): string | undefined => {
  const { compression } = item;
  if (!compression?.held) return undefined;
  if (compression.status === 'compressing') {
    return isHeic(item) ? 'Converting HEIC…' : 'Compressing…';
  }
  const isAsked = !isHeic(item) && (compression.zone === 'ask' || compression.status === 'failed');
  return isAsked ? 'Waiting for your choice…' : 'Preparing image…';
};

const compressionLine = (item: TUploadItem, say: SayBytes): CompressionLine | undefined => {
  const { compression } = item;
  if (!compression || compression.held) return undefined;
  const { originalSize, compressedSize, compressedBlob, gainOk, variant, undoable } = compression;
  const before = say(originalSize);
  const after = compressedSize === undefined ? undefined : say(compressedSize);
  if (isHeic(item)) {
    if (variant === 'compressed') {
      return { action: 'Send as file', words: `Converted HEIC → JPEG · ${before} → ${after}` };
    }
    // One that could not be converted is a file like any other.
    if (!undoable || !compressedBlob) return undefined;
    return {
      action: 'Convert to JPEG',
      words: `Original HEIC · ${before} · sends as file`,
    };
  }
  if (!compressedBlob || !gainOk) return undefined;
  if (variant === 'compressed') {
    return { action: 'Undo compression', words: `Compressed · ${before} → ${after}` };
  }
  return {
    action: 'Compress',
    words: `Original · ${before}${after ? ` (→ ${after} if compressed)` : ''}`,
  };
};

export const fileLines = (
  item: TUploadItem,
  limit: number | undefined,
  say: SayBytes
): FileLines => {
  const { file, compression, animatedImage, animatedThumbnail } = item;
  const isTooLarge = limit !== undefined && file.size > limit;
  const isHeld = !!compression?.held;
  const hasFailed = compression?.status === 'failed';
  return {
    size: !isTooLarge && !isHeld ? say(file.size) : undefined,
    waiting: waitingFor(item),
    compression: compressionLine(item, say),
    canCompressToSend: isTooLarge && !!compression && !isHeld && !hasFailed,
    isAnimating: !!animatedImage?.animated && isRunningAnimatedThumbnailPrep(animatedThumbnail),
    tooLarge: isTooLarge
      ? { size: say(file.size), limit: say(limit), cannotCompress: hasFailed }
      : undefined,
  };
};

/** The limit a homeserver named for a file, if it named any: nothing and 0 are none. */
export const uploadLimitOf = (named: unknown): number | undefined =>
  typeof named === 'number' && named > 0 ? named : undefined;

/** Whether a file keeps the whole message from going out. */
export const holdsBack = ({ file, compression }: TUploadItem, limit: number | undefined): boolean =>
  !!compression?.held || (limit !== undefined && file.size > limit);
