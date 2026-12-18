/**
 * Looping short videos without the seek that freezes WebKitGTK, and starting
 * sound and video there without the read that breaks it (`startsAfterMetadata`).
 *
 * When a looping video reaches its end, the `loop` attribute makes the
 * player seek back to the start on the page's main thread. In WebKitGTK
 * (2.52, with GStreamer) that seek can wait forever on the video demuxer,
 * whose queue is full because the video sink is waiting for the main thread
 * to draw a frame: the page stops answering for good. Loading the video
 * again when it ends starts a new pipeline instead of seeking the old one,
 * so it plays again without that seek.
 */

/**
 * Whether the web view is WebKitGTK: WebKit on Linux, outside Android (the
 * Linux desktop app, and GNOME Web).
 */
export const isWebKitGtk = (userAgent: string): boolean =>
  /\bLinux\b/.test(userAgent) &&
  /\bAppleWebKit\//.test(userAgent) &&
  !/\b(Chrome|Chromium|Android)\b/.test(userAgent);

/** Whether a looping video must restart rather than seek back to loop. */
export const loopsByRestart = (): boolean =>
  typeof navigator !== 'undefined' && isWebKitGtk(navigator.userAgent);

/**
 * Whether a sound or video must load with `preload="metadata"` and start only
 * once its metadata has loaded. WebKitGTK (2.52, with GStreamer 1.24) reads a
 * `blob:` address that an element preloads whole (`preload="auto"`,
 * `autoplay`, or `play()` before the file has loaded) through a ring buffer
 * of 2 MiB, which can take new bytes over ones the player has not read yet.
 * The player then reads the wrong bytes: the file does not load
 * (`MediaError` 4), or the page's process ends on an assertion of the WebM
 * demuxer. An element that loads only the metadata reads the file without
 * that buffer, also once it plays.
 */
export const startsAfterMetadata = (): boolean =>
  typeof navigator !== 'undefined' && isWebKitGtk(navigator.userAgent);

/** `HTMLMediaElement.HAVE_METADATA`. */
const HAVE_METADATA = 1;

type Startable = Pick<HTMLMediaElement, 'play' | 'readyState' | 'addEventListener'>;

/** Plays `media` now, or where it must wait, once its metadata has loaded. */
export const playWhenLoaded = (media: Startable, afterMetadata = startsAfterMetadata()): void => {
  if (afterMetadata && media.readyState < HAVE_METADATA) {
    media.addEventListener('loadedmetadata', () => media.play().catch(() => undefined), {
      once: true,
    });
    return;
  }
  media.play().catch(() => undefined);
};

type Restartable = Pick<HTMLVideoElement, 'ended' | 'load'> & Startable;

/** Videos the user paused, until they play again. */
const pausedByUser = new WeakSet<Restartable>();

/**
 * Notes a video's `pause`: one before its end is the user's, and keeps it
 * from being played again by an `ended` already on its way.
 */
export const notePause = (video: Restartable): void => {
  if (!video.ended) pausedByUser.add(video);
};

/** Notes a video's `play`: whatever the user paused plays again. */
export const notePlay = (video: Restartable): void => {
  pausedByUser.delete(video);
};

/**
 * Plays a video that ended again from its start, by loading it again. One
 * the user paused, or moved back from its end, before this `ended` came is
 * left as it is.
 */
export const restartVideo = (video: Restartable): void => {
  if (!video.ended || pausedByUser.has(video)) return;
  video.load();
  playWhenLoaded(video);
};
