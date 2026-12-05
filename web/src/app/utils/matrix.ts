import {
  EncryptedAttachmentInfo,
  decryptAttachment,
  encryptAttachment,
} from 'browser-encrypt-attachment';
import {
  EventTimeline,
  MatrixClient,
  MatrixError,
  MatrixEvent,
  Room,
  RoomMember,
} from 'matrix-js-sdk';
import {
  MEDIA_TOO_LARGE,
  MediaTooLargeError,
  MediaClient,
  fetchNative,
  isNativeMediaSrc,
  nativeDecryptingSrc,
  nativeWithin,
  readWithin,
} from './media/mediaClient';

export { MediaTooLargeError };
import { IImageInfo, IThumbnailContent, IVideoInfo } from '../../types/matrix/common';
import { AccountDataEvent } from '../../types/matrix/accountData';
import { getStateEvent } from './room';
import { Membership, StateEvent } from '../../types/matrix/room';
import { getFileName } from './fileName';
import { BackendError } from '../../backend/client';

const DOMAIN_REGEX = /\b(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}\b/;

export const isServerName = (serverName: string): boolean => DOMAIN_REGEX.test(serverName);

const matchMxId = (id: string): RegExpMatchArray | null => id.match(/^([@$+#])([^\s:]+):(\S+)$/);

const validMxId = (id: string): boolean => !!matchMxId(id);

export const getMxIdServer = (userId: string): string | undefined => matchMxId(userId)?.[3];

export const getMxIdLocalPart = (userId: string): string | undefined => matchMxId(userId)?.[2];

export const isUserId = (id: string): boolean => validMxId(id) && id.startsWith('@');

export const isRoomId = (id: string): boolean => id.startsWith('!');

export const isRoomAlias = (id: string): boolean => validMxId(id) && id.startsWith('#');

export const getCanonicalAliasRoomId = (mx: MatrixClient, alias: string): string | undefined =>
  mx
    .getRooms()
    ?.find(
      (room) =>
        room.getCanonicalAlias() === alias &&
        getStateEvent(room, StateEvent.RoomTombstone) === undefined
    )?.roomId;

export const getCanonicalAliasOrRoomId = (mx: MatrixClient, roomId: string): string => {
  const room = mx.getRoom(roomId);
  if (!room) return roomId;
  if (getStateEvent(room, StateEvent.RoomTombstone) !== undefined) return roomId;
  const alias = room.getCanonicalAlias();
  if (alias && getCanonicalAliasRoomId(mx, alias) === roomId) {
    return alias;
  }
  return roomId;
};

export const getImageInfo = (img: HTMLImageElement, fileOrBlob: File | Blob): IImageInfo => {
  const info: IImageInfo = {};
  info.w = img.width;
  info.h = img.height;
  info.mimetype = fileOrBlob.type;
  info.size = fileOrBlob.size;
  return info;
};

export const getVideoInfo = (video: HTMLVideoElement, fileOrBlob: File | Blob): IVideoInfo => {
  const info: IVideoInfo = {};
  info.duration = Number.isNaN(video.duration) ? undefined : Math.floor(video.duration * 1000);
  info.w = video.videoWidth;
  info.h = video.videoHeight;
  info.mimetype = fileOrBlob.type;
  info.size = fileOrBlob.size;
  return info;
};

export const getThumbnailContent = (thumbnailInfo: {
  thumbnail: File | Blob;
  encInfo: EncryptedAttachmentInfo | undefined;
  mxc: string;
  width: number;
  height: number;
}): IThumbnailContent => {
  const { thumbnail, encInfo, mxc, width, height } = thumbnailInfo;

  const content: IThumbnailContent = {
    thumbnail_info: {
      mimetype: thumbnail.type,
      size: thumbnail.size,
      w: width,
      h: height,
    },
  };
  if (encInfo) {
    content.thumbnail_file = {
      ...encInfo,
      url: mxc,
    };
  } else {
    content.thumbnail_url = mxc;
  }
  return content;
};

export const encryptFile = async (
  file: File | Blob
): Promise<{
  encInfo: EncryptedAttachmentInfo;
  file: File;
  originalFile: File | Blob;
}> => {
  const dataBuffer = await file.arrayBuffer();
  const encryptedAttachment = await encryptAttachment(dataBuffer);
  const encFile = new File([encryptedAttachment.data], getFileName(file), {
    type: file.type,
  });
  return {
    encInfo: encryptedAttachment.info,
    file: encFile,
    originalFile: file,
  };
};

export const decryptFile = async (
  dataBuffer: ArrayBuffer,
  type: string,
  encInfo: EncryptedAttachmentInfo
): Promise<Blob> => {
  const dataArray = await decryptAttachment(dataBuffer, encInfo);
  const blob = new Blob([dataArray], { type });
  return blob;
};

export type TUploadContent = File | Blob;

export const matrixEventByRecency = (m1: MatrixEvent, m2: MatrixEvent) => m2.getTs() - m1.getTs();

export const factoryEventSentBy = (senderId: string) => (ev: MatrixEvent) =>
  ev.getSender() === senderId;

export const eventWithShortcode = (ev: MatrixEvent) =>
  typeof ev.getContent().shortcode === 'string';

export const getDMRoomFor = (mx: MatrixClient, userId: string): Room | undefined => {
  const dmLikeRooms = mx
    .getRooms()
    .filter(
      (room) =>
        room.getMyMembership() === Membership.Join &&
        room.hasEncryptionStateEvent() &&
        room.getMembers().length <= 2
    );

  return dmLikeRooms.find((room) => room.getMember(userId));
};

export const guessDmRoomUserId = (room: Room, myUserId: string): string => {
  const getOldestMember = (members: RoomMember[]): RoomMember | undefined => {
    let oldestMemberTs: number | undefined;
    let oldestMember: RoomMember | undefined;

    const pickOldestMember = (member: RoomMember) => {
      if (member.userId === myUserId) return;

      if (
        oldestMemberTs === undefined ||
        (member.events.member && member.events.member.getTs() < oldestMemberTs)
      ) {
        oldestMember = member;
        oldestMemberTs = member.events.member?.getTs();
      }
    };

    members.forEach(pickOldestMember);

    return oldestMember;
  };

  // Pick the joined user who's been here longest (and isn't us),
  const member = getOldestMember(room.getJoinedMembers());
  if (member) return member.userId;

  // if there are no joined members other than us, use the oldest member
  const member1 = getOldestMember(
    room.getLiveTimeline().getState(EventTimeline.FORWARDS)?.getMembers() ?? []
  );
  return member1?.userId ?? myUserId;
};

export const addRoomIdToMDirect = async (
  mx: MatrixClient,
  roomId: string,
  userId: string
): Promise<void> => {
  const mDirectsEvent = mx.getAccountData(AccountDataEvent.Direct as any);
  let userIdToRoomIds: Record<string, string[]> = {};

  if (typeof mDirectsEvent !== 'undefined')
    userIdToRoomIds = structuredClone(mDirectsEvent.getContent());

  // remove it from the lists of any others users
  // (it can only be a DM room for one person)
  Object.keys(userIdToRoomIds).forEach((targetUserId) => {
    const roomIds = userIdToRoomIds[targetUserId];

    if (targetUserId !== userId) {
      const indexOfRoomId = roomIds.indexOf(roomId);
      if (indexOfRoomId > -1) {
        roomIds.splice(indexOfRoomId, 1);
      }
    }
  });

  const roomIds = userIdToRoomIds[userId] || [];
  if (roomIds.indexOf(roomId) === -1) {
    roomIds.push(roomId);
  }
  userIdToRoomIds[userId] = roomIds;

  await mx.setAccountData(AccountDataEvent.Direct as any, userIdToRoomIds as any);
};

export const removeRoomIdFromMDirect = async (mx: MatrixClient, roomId: string): Promise<void> => {
  const mDirectsEvent = mx.getAccountData(AccountDataEvent.Direct as any);
  let userIdToRoomIds: Record<string, string[]> = {};

  if (typeof mDirectsEvent !== 'undefined')
    userIdToRoomIds = structuredClone(mDirectsEvent.getContent());

  Object.keys(userIdToRoomIds).forEach((targetUserId) => {
    const roomIds = userIdToRoomIds[targetUserId];
    const indexOfRoomId = roomIds.indexOf(roomId);
    if (indexOfRoomId > -1) {
      roomIds.splice(indexOfRoomId, 1);
    }
  });

  await mx.setAccountData(AccountDataEvent.Direct as any, userIdToRoomIds as any);
};

export const mxcUrlToHttp = (
  mx: Pick<MediaClient, 'mxcUrlToHttp'>,
  mxcUrl: string,
  useAuthentication?: boolean,
  width?: number,
  height?: number,
  resizeMethod?: string,
  allowDirectLinks?: boolean,
  allowRedirects?: boolean
): string | null =>
  mx.mxcUrlToHttp(
    mxcUrl,
    width,
    height,
    resizeMethod,
    allowDirectLinks,
    allowRedirects,
    useAuthentication
  );

// The access token must only ever ride on requests to our own homeserver. Some
// media URLs (X/Twitter preview photos, remote og:image links) point at
// third-party hosts; a bearer header there would leak the token and trip a
// CORS preflight those hosts reject. Returns the token only for same-origin
// (homeserver) URLs.
export const tokenForSameOrigin = (
  src: string,
  baseUrl: string,
  token: string | null | undefined
): string | null | undefined => {
  try {
    return new URL(src).origin === new URL(baseUrl).origin ? token : undefined;
  } catch {
    return undefined;
  }
};

/**
 * A file, read whole; with `maxBytes`, read no further than that, and a
 * larger one refused as {@link MediaTooLargeError} (a preview is skipped
 * rather than read whole).
 */
export const downloadMedia = async (
  src: string,
  accessToken?: string | null,
  signal?: AbortSignal,
  maxBytes?: number
): Promise<Blob> => {
  const headers: Record<string, string> = {};
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  const url = maxBytes === undefined ? src : nativeWithin(src, maxBytes);
  const res = await fetchNative(url, { method: 'GET', headers, signal });
  if (res.status === MEDIA_TOO_LARGE && isNativeMediaSrc(src)) throw new MediaTooLargeError();
  if (!res.ok) throw new Error(`Media download failed: ${res.status}`);
  return maxBytes === undefined ? res.blob() : readWithin(res, maxBytes);
};

export const downloadEncryptedMedia = async (
  src: string,
  decryptContent: (buf: ArrayBuffer) => Promise<Blob>,
  accessToken?: string | null,
  maxBytes?: number
): Promise<Blob> => {
  const encryptedContent = await downloadMedia(src, accessToken, undefined, maxBytes);
  const decryptedContent = await decryptContent(await encryptedContent.arrayBuffer());

  return decryptedContent;
};

/**
 * An encrypted file, decrypted, typed as `type`. In the desktop and mobile
 * apps the backend decrypts it (`src` is its download address); in a browser
 * the page downloads the ciphertext and decrypts it.
 */
export const downloadDecryptedMedia = async (
  src: string,
  type: string,
  encInfo: EncryptedAttachmentInfo,
  accessToken?: string | null,
  maxBytes?: number
): Promise<Blob> => {
  const native = nativeDecryptingSrc(src, encInfo);
  if (native) {
    const decrypted = await downloadMedia(native, undefined, undefined, maxBytes);
    return decrypted.slice(0, decrypted.size, type);
  }
  return downloadEncryptedMedia(
    src,
    (buf) => decryptFile(buf, type, encInfo),
    accessToken,
    maxBytes
  );
};

export type DownloadProgress = {
  received: number;
  // Undefined when the server omits Content-Length — callers should treat this
  // as an indeterminate download (animated bar rather than a percentage).
  total?: number;
};

export type DownloadMediaOptions = {
  accessToken?: string | null;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
  // Drop-in replacement for the global fetch. Native builds pass the Tauri HTTP
  // client here to download cross-origin URLs the webview's CORS policy blocks.
  fetchImpl?: typeof fetch;
};

// Like downloadMedia, but streams the response body so callers can report
// progress and abort mid-flight. Falls back to a single blob read when the
// runtime can't stream (no ReadableStream body).
export const downloadMediaWithProgress = async (
  src: string,
  { accessToken, signal, onProgress, fetchImpl }: DownloadMediaOptions = {}
): Promise<Blob> => {
  const headers: Record<string, string> = {};
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  const res = await (fetchImpl ?? fetchNative)(src, { method: 'GET', headers, signal });
  if (!res.ok) throw new Error(`Media download failed: ${res.status}`);

  const lengthHeader = res.headers.get('Content-Length');
  const parsedTotal = lengthHeader ? parseInt(lengthHeader, 10) : NaN;
  const total = Number.isFinite(parsedTotal) ? parsedTotal : undefined;
  const contentType = res.headers.get('Content-Type') ?? undefined;

  if (!res.body || typeof res.body.getReader !== 'function') {
    const blob = await res.blob();
    onProgress?.({ received: blob.size, total: total ?? blob.size });
    return blob;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  onProgress?.({ received: 0, total });
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.length;
      onProgress?.({ received, total });
    }
  }
  return new Blob(chunks as BlobPart[], contentType ? { type: contentType } : undefined);
};

/** An item a batch of actions could not do, and why. */
export type ActionFailure<T> = { item: T; index: number; error: unknown };

/**
 * Runs an action for each item in turn, waiting out the homeserver's rate
 * limit and trying again a few times. Resolves with the items that failed,
 * in order; with `stopOnFailure` the items after the first failure are not
 * tried.
 */
/** The longest a batch waits after a rate limit, whatever the homeserver asks. */
export const MAX_RATE_LIMIT_WAIT_MS = 60_000;

const sleepFor = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export const rateLimitedActions = async <T, R = void>(
  data: T[],
  callback: (item: T, index: number) => Promise<R>,
  {
    maxRetryCount = 5,
    stopOnFailure = false,
    sleep = sleepFor,
  }: { maxRetryCount?: number; stopOnFailure?: boolean; sleep?: (ms: number) => Promise<void> } = {}
): Promise<ActionFailure<T>[]> => {
  const failures: ActionFailure<T>[] = [];
  let actionInterval = 0;
  const sleepForMs = sleep;

  const performAction = async (dataItem: T, index: number, retryCount: number) => {
    let err: unknown;
    try {
      await callback(dataItem, index);
      return true;
    } catch (error) {
      err = error;
    }

    // A homeserver's 429 comes as a `MatrixError` from matrix-js-sdk, and as
    // a `BackendError` that carries the homeserver's answer from the backend.
    const backendLimit = err instanceof BackendError ? err.matrix : undefined;
    const limited =
      backendLimit !== undefined
        ? backendLimit.status === 429
        : (err as MatrixError | undefined)?.httpStatus === 429;
    if (!limited || retryCount >= maxRetryCount) {
      failures.push({ item: dataItem, index, error: err });
      return false;
    }

    // A homeserver may ask for any wait at all: past the cap the batch goes
    // on and, if still limited, counts it as a failed try.
    const waitMS = Math.min(
      (backendLimit !== undefined
        ? backendLimit.retryAfterMs
        : (err as MatrixError).getRetryAfterMs()) ?? 3000,
      MAX_RATE_LIMIT_WAIT_MS
    );
    actionInterval = Math.min(waitMS * 1.5, MAX_RATE_LIMIT_WAIT_MS);
    await sleepForMs(waitMS);
    return performAction(dataItem, index, retryCount + 1);
  };

  for (let i = 0; i < data.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const done = await performAction(data[i], i, 0);
    if (!done && stopOnFailure) break;
    if (actionInterval > 0 && i < data.length - 1) {
      // eslint-disable-next-line no-await-in-loop
      await sleepForMs(actionInterval);
    }
  }
  return failures;
};

export const knockSupported = (version: string): boolean => {
  const unsupportedVersion = ['1', '2', '3', '4', '5', '6'];
  return !unsupportedVersion.includes(version);
};
export const restrictedSupported = (version: string): boolean => {
  const unsupportedVersion = ['1', '2', '3', '4', '5', '6', '7'];
  return !unsupportedVersion.includes(version);
};
export const knockRestrictedSupported = (version: string): boolean => {
  const unsupportedVersion = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
  return !unsupportedVersion.includes(version);
};
export const creatorsSupported = (version: string): boolean => {
  const unsupportedVersion = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11'];
  return !unsupportedVersion.includes(version);
};
