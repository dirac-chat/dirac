import { atom } from 'jotai';
import { atomFamily } from 'jotai-family';
import { Descendant } from 'slate';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { IEventRelation, IMentions } from 'matrix-js-sdk';
import { createUploadAtomFamily } from '../upload';
import { TUploadContent } from '../../utils/matrix';
import { createListAtom } from '../list';
import {
  AnimatedImageInspection,
  AnimatedThumbnailPrepResult,
} from '../../utils/media/animatedThumbnailTypes';
import {
  CompressionAction,
  CompressionCategory,
  ImageClassification,
  TransparentMode,
} from '../../utils/media/compression/types';

export type TUploadMetadata = {
  markedAsSpoiler: boolean;
};

export type TUploadCompressionStatus = 'pending' | 'compressing' | 'ready' | 'failed';

// Per-image compression state for flagged uploads (Ask/Auto zones). Skip-zone
// and non-image uploads carry no `compression` field and use the fast path.
export type TUploadCompression = {
  classification: ImageClassification;
  category: CompressionCategory;
  zone: 'ask' | 'auto';
  status: TUploadCompressionStatus;
  // While held, the upload card must not auto-start the upload (awaiting the
  // trial result and/or the user's decision).
  held: boolean;
  // Which variant is currently staged as `item.file`.
  variant: 'original' | 'compressed';
  // Unencrypted source blobs for each variant (the original is geo-stripped).
  originalBlob: File;
  compressedBlob?: File;
  originalSize: number;
  compressedSize?: number;
  action?: CompressionAction;
  // Whether the trial result cleared the gain-gate (compressed variant worth it).
  gainOk?: boolean;
  // The compressed variant is available to toggle to/from until the message is
  // posted (per-image Undo).
  undoable: boolean;
  failedReason?: string;
  // Transparent-only: which shrink lever produced `compressedBlob` (dialog
  // opt-ins beyond the default downscale-to-PNG).
  transparentMode?: TransparentMode;
};

// The composer text that travels with an attachment. When set, this becomes the
// media event's `body`/`formatted_body` caption (MSC2530), and any reply/mention
// metadata for the message rides on the same event — so "a message with an image
// attached" is a single event, not a separate text + image pair. Bound to an item
// (not a transient ref) so it survives upload retries and stays with its file.
export type TUploadCaption = {
  body: string;
  formattedBody?: string;
  mentions?: IMentions;
};

export type TUploadItem = {
  id: string;
  file: TUploadContent;
  originalFile: TUploadContent;
  metadata: TUploadMetadata;
  encInfo: EncryptedAttachmentInfo | undefined;
  animatedImage?: AnimatedImageInspection;
  animatedThumbnail: AnimatedThumbnailPrepResult;
  compression?: TUploadCompression;
  caption?: TUploadCaption;
};

export type TUploadListAtom = ReturnType<typeof createListAtom<TUploadItem>>;

/**
 * What the drafts below are kept by: a room's main timeline, or one thread
 * of it. Each has a draft of its own (text, the message it answers, staged
 * files), so what was written for one is never sent to another when the user
 * moves between them. Room IDs never hold a space.
 */
export const draftKey = (roomId: string, threadRootId?: string): string =>
  threadRootId ? `${roomId} ${threadRootId}` : roomId;

export const roomIdToUploadItemsAtomFamily = atomFamily<string, TUploadListAtom>(createListAtom);

export const roomUploadAtomFamily = createUploadAtomFamily();

export type RoomIdToMsgAction =
  | {
      type: 'PUT';
      roomId: string;
      msg: Descendant[];
    }
  | {
      type: 'DELETE';
      roomId: string;
    };

const createMsgDraftAtom = () => atom<Descendant[]>([]);
export type TMsgDraftAtom = ReturnType<typeof createMsgDraftAtom>;
export const roomIdToMsgDraftAtomFamily = atomFamily<string, TMsgDraftAtom>(() =>
  createMsgDraftAtom()
);

export type IReplyDraft = {
  userId: string;
  eventId: string;
  body: string;
  formattedBody?: string | undefined;
  relation?: IEventRelation | undefined;
};
const createReplyDraftAtom = () => atom<IReplyDraft | undefined>(undefined);
export type TReplyDraftAtom = ReturnType<typeof createReplyDraftAtom>;
export const roomIdToReplyDraftAtomFamily = atomFamily<string, TReplyDraftAtom>(() =>
  createReplyDraftAtom()
);
