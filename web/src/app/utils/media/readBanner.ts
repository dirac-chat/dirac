/* eslint-disable no-await-in-loop, max-classes-per-file */
import {
  MEDIA_TOO_LARGE,
  fetchNative,
  isNativeMediaSrc,
  nativeHead,
  nativeWithin,
} from './mediaClient';
import { abortWhenStill } from './mediaPatience';
import { Arrived, PictureStart, firstFrameOf, startOf } from './movingPicture';

/** The most of a file that is loaded for a banner, moving or not. */
export const BANNER_BYTES = 10 * 1024 * 1024;
/** The most of its beginning the apps' backend is asked for: the first frame is in it. */
const HEAD_BYTES = 2 * 1024 * 1024;
/** As much of its beginning says whether a file moves. */
const LOOK_BYTES = 64 * 1024;
/** After this long without the file its beginning is asked for by itself, which holds a first frame. */
const SLOW_MS = 2_000;
const SLOW_BYTES = 512 * 1024;
/** How long a transfer may bring nothing. */
const PATIENCE_MS = 30_000;

export class BannerAnswerError extends Error {
  constructor(readonly status: number) {
    super(`The banner was answered with ${status}`);
  }
}
export class BannerTooLargeError extends Error {}

export type BannerFile =
  /** All of a picture that stands still. */
  | { t: 'still'; blob: Blob }
  /** All of one that moves. */
  | { t: 'moving'; blob: Blob; start: PictureStart }
  /** One that moves, given up: only its first frame is there. */
  | { t: 'given up' };

type Reading = {
  token: string | null;
  signal: AbortSignal;
  /** Whether one that moves is read to its end, and not only its first frame. */
  whole: boolean;
  /** Called with the first frame of one that moves while the rest is on its way. */
  onFirst: (frame: Blob) => void;
};

const ask = async (url: string, { token, signal }: Reading): Promise<Response> => {
  const response = await fetchNative(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal,
  });
  if (!response.ok && response.status !== MEDIA_TOO_LARGE) {
    throw new BannerAnswerError(response.status);
  }
  return response;
};

/**
 * Reads a file as it comes and stops, which ends its transfer, as soon as
 * what it has decides it. `look` sees its beginning, and may stop it there.
 */
const readStream = async (
  response: Response,
  reading: Reading,
  look: (start: PictureStart) => boolean,
  moved: () => void = () => undefined
): Promise<BannerFile | undefined> => {
  const reader = response.body?.getReader();
  if (!reader) throw new BannerAnswerError(response.status);
  const arrived = new Arrived();
  const tooLong = Number(response.headers.get('Content-Length')) > BANNER_BYTES;
  let start: PictureStart = { frames: 0 };
  let first: Blob | undefined;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      reading.signal.throwIfAborted();
      moved();
      if (value) arrived.add(value);
      const { bytes } = arrived;
      const enough = tooLong || arrived.length > BANNER_BYTES;
      const worthLook = arrived.worthLook() || arrived.length > BANNER_BYTES || done;
      if ((start.moves === undefined && worthLook) || done) start = startOf(bytes, done);
      if (!look(start)) return undefined;
      // The first frame of one that has not said yet is all of it, or stands for it.
      if (start.moves !== false) {
        if (!first && worthLook) {
          first = firstFrameOf(bytes);
          if (first) reading.onFirst(first);
        }
        if (first && (enough || !reading.whole)) return { t: 'given up' };
      }
      if (done) {
        if (!bytes.length) throw new BannerAnswerError(204);
        const blob = new Blob([bytes], { type: response.headers.get('Content-Type') ?? '' });
        return start.moves ? { t: 'moving', blob, start } : { t: 'still', blob };
      }
      if (arrived.length > BANNER_BYTES || (enough && start.moves === false)) {
        throw new BannerTooLargeError();
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
};

/** The same in the browser, where a transfer that brings nothing for a while is given up. */
const readFromHomeserver = async (
  url: string,
  reading: Reading,
  look: (start: PictureStart) => boolean
) => {
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (reading.signal.aborted) stop();
  reading.signal.addEventListener('abort', stop);
  const patience = abortWhenStill(controller, url, PATIENCE_MS);
  try {
    const { signal } = controller;
    const response = await ask(url, { ...reading, signal });
    patience.moved();
    return await readStream(response, { ...reading, signal }, look, patience.moved);
  } finally {
    patience.end();
    reading.signal.removeEventListener('abort', stop);
    // Not every browser ends a transfer whose reader is done with it.
    stop();
  }
};

const readHead = async (url: string, bytes: number, reading: Reading): Promise<Uint8Array> => {
  const response = await ask(nativeHead(url, bytes), reading);
  if (!response.ok) throw new BannerTooLargeError();
  return new Uint8Array(await response.arrayBuffer());
};

/** Shows the first frame of a file that is a while in coming, until `signal` ends. */
const showFirst = (url: string, reading: Reading) => {
  const timer = setTimeout(async () => {
    const head = await readHead(url, SLOW_BYTES, reading).catch(() => undefined);
    if (!head || reading.signal.aborted || startOf(head).moves === false) return;
    const first = firstFrameOf(head);
    if (first) reading.onFirst(first);
  }, SLOW_MS);
  reading.signal.addEventListener('abort', () => clearTimeout(timer));
};

/**
 * Loads the picture at `url` for a banner. In the browser it is read as it
 * comes. The apps' backend answers a file only once it has it, so it is told
 * how much of it to read at the most.
 */
export const readBanner = async (url: string, reading: Reading): Promise<BannerFile> => {
  const always = () => true;
  if (!isNativeMediaSrc(url)) {
    return (await readFromHomeserver(url, reading, always)) as BannerFile;
  }
  const most = reading.whole ? BANNER_BYTES : HEAD_BYTES;
  const meanwhile = new AbortController();
  const stop = () => meanwhile.abort();
  reading.signal.addEventListener('abort', stop);
  showFirst(url, { ...reading, signal: meanwhile.signal });
  const response = await ask(nativeWithin(url, most), reading).finally(() => {
    reading.signal.removeEventListener('abort', stop);
    stop();
  });
  if (response.ok) return (await readStream(response, reading, always)) as BannerFile;
  const head = await readHead(url, HEAD_BYTES, reading);
  const first = startOf(head).moves !== false ? firstFrameOf(head) : undefined;
  if (first) {
    reading.onFirst(first);
    return { t: 'given up' };
  }
  // A still picture that is only more than this much.
  if (reading.whole) throw new BannerTooLargeError();
  return readBanner(url, { ...reading, whole: true });
};

/**
 * Looks into the file a banner was made of, for one the homeserver shows
 * still: undefined when it does not move either, and then no more of it is
 * transferred.
 */
export const lookIntoFile = async (
  url: string,
  reading: Reading
): Promise<BannerFile | undefined> => {
  const look = (start: PictureStart) => start.moves !== false;
  if (isNativeMediaSrc(url)) {
    const head = await readHead(url, LOOK_BYTES, reading);
    const start = startOf(head, head.length < LOOK_BYTES);
    if (!look(start)) return undefined;
    const response = await ask(nativeWithin(url, BANNER_BYTES), reading);
    if (!response.ok) return { t: 'given up' };
    return readStream(response, reading, look);
  }
  return readFromHomeserver(url, reading, look);
};
