import { readAvatarMedia, removeAvatarMedia, writeAvatarMedia } from '../avatar-media-store';
import {
  avatarClientScope,
  avatarDiskScope,
  avatarGeneration,
  avatarSessionActive,
  subscribeAvatarSession,
} from './avatarSession';
import { BANNER_SIZE, avatarSource } from './avatarSource';
import { bannerNote, noteBanner } from './bannerNotes';
import { inspectPackMedia } from './inspectPackMedia';
import { nativeMediaBase, type MediaClient } from './mediaClient';
import { PictureStart, firstFrameOf, startOf } from './movingPicture';
import {
  BANNER_BYTES,
  BannerAnswerError,
  BannerFile,
  lookIntoFile,
  readBanner,
} from './readBanner';
import { receivedImage } from './receivedMedia';

/** The most pixels of a banner that stands still. */
const STILL_PIXELS = 24_000_000;
/**
 * The most pixels a moving one has in all its frames. Browsers keep the frames
 * they have decoded, at four bytes a pixel, while it is shown.
 */
export const MOVING_PIXELS = 48_000_000;
/** How long after it failed a banner is asked for again while its card is open. */
export const AGAIN_MS = 30_000;

export const movesWithinLimits = (bytes: number, start: PictureStart): boolean =>
  bytes <= BANNER_BYTES &&
  (start.width ?? 0) > 0 &&
  (start.width ?? 0) * (start.height ?? 0) * start.frames <= MOVING_PIXELS;

/** What there is to show of a banner: its still picture first, then the moving one. */
export type BannerPictures = { still?: string; moving?: string };

type Entry = {
  client: MediaClient;
  mxc: string;
  moves: boolean;
  shown: BannerPictures;
  bytes: number;
  users: number;
  /** All there is to show is there. */
  done: boolean;
  running?: AbortController;
  /** The homeserver's own picture of it is there, and does not move. */
  answered?: boolean;
  failedAt?: number;
  listeners: Set<() => void>;
};

const entries = new Map<string, Entry>();
const NOTHING: BannerPictures = {};

/** What banners that no card shows may keep in memory, to be there at once again. */
const idleBytes = (): number => {
  if (!nativeMediaBase()) return 16 * 1024 * 1024;
  return /Android/i.test(globalThis.navigator?.userAgent ?? '') ? 3 * 1024 * 1024 : 6 * 1024 * 1024;
};

const keyOf = (client: MediaClient, mxc: string, moves: boolean) =>
  JSON.stringify([avatarClientScope(client), mxc, moves]);

const drop = (key: string, entry: Entry) => {
  entry.running?.abort();
  entries.delete(key);
  const { still, moving } = entry.shown;
  if (still) URL.revokeObjectURL(still);
  if (moving) URL.revokeObjectURL(moving);
};

const trim = () => {
  const idle = [...entries].filter(([, { users }]) => users === 0);
  let bytes = idle.reduce((sum, [, entry]) => sum + entry.bytes, 0);
  idle.forEach(([key, entry]) => {
    if (bytes <= idleBytes()) return;
    bytes -= entry.bytes;
    drop(key, entry);
  });
};

// A sign-in that ends, and a cleared cache, leave nothing of it in memory.
subscribeAvatarSession(() =>
  [...entries].forEach(([key, entry]) => {
    drop(key, entry);
    // eslint-disable-next-line no-param-reassign
    entry.shown = NOTHING;
    entry.listeners.forEach((listener) => listener());
  })
);

const diskKey = (client: MediaClient, mxc: string, kind: 'still' | 'moving') =>
  JSON.stringify([avatarDiskScope(client), mxc, 'banner', kind]);

const put = async (entry: Entry, kind: 'still' | 'moving', blob: Blob, keep: boolean) => {
  const generation = avatarGeneration();
  const picture = await receivedImage(blob);
  if (!avatarSessionActive(entry.client, generation)) return;
  if (!entry.shown[kind]) {
    // eslint-disable-next-line no-param-reassign
    entry.shown = { ...entry.shown, [kind]: URL.createObjectURL(picture) };
    // eslint-disable-next-line no-param-reassign
    entry.bytes += picture.size;
    entry.listeners.forEach((listener) => listener());
  }
  if (!keep) return;
  const key = diskKey(entry.client, entry.mxc, kind);
  const { epoch } = await readAvatarMedia(key);
  if (avatarSessionActive(entry.client, generation)) await writeAvatarMedia(key, picture, epoch);
};

const kept = async (entry: Entry, kind: 'still' | 'moving') => {
  const key = diskKey(entry.client, entry.mxc, kind);
  const { blob } = await readAvatarMedia(key);
  if (!blob) return false;
  try {
    await put(entry, kind, blob, false);
    return true;
  } catch {
    await removeAvatarMedia(key);
    return false;
  }
};

const still = async (entry: Entry, blob: Blob) => {
  const { width, height } = inspectPackMedia(new Uint8Array(await blob.arrayBuffer()), blob.type);
  if ((width ?? 0) * (height ?? 0) > STILL_PIXELS) throw new Error('The banner is too large');
  await put(entry, 'still', blob, true);
};

/**
 * Whether what came for a picture of a banner is the banner's file itself:
 * homeservers send that where they would have had to make it larger. A JPEG
 * larger than was asked for is no picture they made.
 */
const isFile = async (blob: Blob): Promise<boolean> => {
  const { format, width, height } = inspectPackMedia(
    new Uint8Array(await blob.arrayBuffer()),
    blob.type
  );
  return (
    format === 'jpeg' && ((width ?? 0) > BANNER_SIZE.width || (height ?? 0) > BANNER_SIZE.height)
  );
};

/** Shows the banner of `entry`, with as few requests as it takes. */
const load = async (entry: Entry, signal: AbortSignal) => {
  const { client, mxc, moves } = entry;
  const signIn = client.owner?.signIn;
  const [hasStill, hasMoving] = await Promise.all([
    entry.shown.still ? true : kept(entry, 'still'),
    moves && (entry.shown.moving ? true : kept(entry, 'moving')),
  ]);
  if (hasMoving) return;
  const note = bannerNote(signIn, mxc);
  const url = (animated: boolean, original: boolean) =>
    avatarSource(client, mxc, 0, animated, true, original, true);
  let firsts: Promise<unknown> = Promise.resolve();
  const reading = (whole: boolean) => ({
    token: client.getAccessToken(),
    signal,
    whole,
    onFirst: (frame: Blob) => {
      if (!signal.aborted) firsts = still(entry, frame).catch(() => undefined);
    },
  });
  /** Shows one that was read; whether it is one that moves. */
  const show = async (file: BannerFile): Promise<boolean> => {
    if (file.t === 'given up') return false;
    if (file.t === 'still') {
      await still(entry, file.blob);
      return false;
    }
    const bytes = new Uint8Array(await file.blob.arrayBuffer());
    const first = firstFrameOf(bytes);
    if (first && !entry.shown.still) await still(entry, first).catch(() => undefined);
    if (!movesWithinLimits(bytes.length, file.start)) return false;
    if (moves) await put(entry, 'moving', file.blob, true);
    return moves;
  };

  if (!moves || note !== undefined) {
    if (!hasStill) await show(await readBanner(url(false, false), reading(false)));
    if (!moves || note !== 'original') return;
  } else if (!entry.answered) {
    const file = await readBanner(url(true, false), reading(true));
    if (await show(file)) return;
    if (file.t === 'still' && (await isFile(file.blob))) {
      noteBanner(signIn, mxc, 'still');
      return;
    }
    if (file.t !== 'still') {
      // The homeserver's own is too much already: what it was made of is no less.
      await firsts;
      noteBanner(signIn, mxc, 'large');
      return;
    }
    // eslint-disable-next-line no-param-reassign
    entry.answered = true;
  }
  const file = await lookIntoFile(url(true, true), reading(true)).catch((error) => {
    // One it does not hand out is not asked for again and again.
    const refused =
      error instanceof BannerAnswerError && error.status < 500 && error.status !== 429;
    if (refused) return 'refused' as const;
    throw error;
  });
  signal.throwIfAborted();
  if (file === 'refused') return;
  if (file && file.t !== 'still' && (await show(file))) noteBanner(signIn, mxc, 'original');
  else noteBanner(signIn, mxc, file ? 'large' : 'still');
  await firsts;
};

const start = (entry: Entry) => {
  if (entry.done || entry.running) return;
  if (entry.failedAt !== undefined && Date.now() - entry.failedAt < AGAIN_MS) return;
  const running = new AbortController();
  /* eslint-disable no-param-reassign -- the entry is what changes here */
  entry.running = running;
  load(entry, running.signal)
    .then(
      () => {
        if (!running.signal.aborted) entry.done = true;
      },
      () => {
        if (!running.signal.aborted) entry.failedAt = Date.now();
      }
    )
    .finally(() => {
      if (entry.running === running) entry.running = undefined;
    });
  /* eslint-enable no-param-reassign */
};

/**
 * Loads a banner for as long as it is looked at. `listener` hears each time
 * there is more to show ({@link bannerPictures}). Nobody looking at it any
 * more ends what is still on its way.
 */
export const watchBanner = (
  client: MediaClient,
  mxc: string,
  moves: boolean,
  listener: () => void
): (() => void) => {
  const key = keyOf(client, mxc, moves);
  let entry = entries.get(key);
  // The one used last goes last.
  entries.delete(key);
  entry ??= {
    client,
    mxc,
    moves,
    shown: NOTHING,
    bytes: 0,
    users: 0,
    done: false,
    listeners: new Set(),
  };
  const watched = entry;
  entries.set(key, watched);
  watched.users += 1;
  watched.listeners.add(listener);
  start(watched);
  const again = () => {
    watched.failedAt = undefined;
    start(watched);
  };
  const timer = setInterval(() => start(watched), AGAIN_MS + 100);
  window.addEventListener('online', again);
  return () => {
    clearInterval(timer);
    window.removeEventListener('online', again);
    watched.listeners.delete(listener);
    watched.users -= 1;
    // Another view may take it over in the same moment.
    setTimeout(() => {
      if (watched.users > 0) return;
      watched.running?.abort();
      watched.running = undefined;
      trim();
    }, 0);
  };
};

/** What there is to show of a banner now, without asking for any more. */
export const bannerPictures = (client: MediaClient, mxc: string, moves: boolean): BannerPictures =>
  entries.get(keyOf(client, mxc, moves))?.shown ?? NOTHING;

/** Keeps a banner that was just uploaded, which spares loading it. */
export const seedBanner = async (client: MediaClient, mxc: string, file: Blob): Promise<void> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const begun = startOf(bytes, true);
  const moving = begun.moves && movesWithinLimits(bytes.length, begun);
  const first = begun.moves ? firstFrameOf(bytes) : file;
  if (!begun.moves) noteBanner(client.owner?.signIn, mxc, 'still');
  await Promise.all(
    [true, false].map(async (moves) => {
      const entry: Entry = {
        client,
        mxc,
        moves,
        shown: NOTHING,
        bytes: 0,
        users: 0,
        done: false,
        listeners: new Set(),
      };
      if (first) await put(entry, 'still', first, moves);
      if (moves && moving) await put(entry, 'moving', file, true);
      const key = keyOf(client, mxc, moves);
      if (entries.has(key)) return;
      entry.done = !!entry.shown.still;
      entries.set(key, entry);
    })
  );
  trim();
};
