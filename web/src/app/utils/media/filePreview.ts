// What a file about to be sent is previewed as, and the work that makes a
// preview the webview can draw: a HEIC decoded small in its worker, a still
// frame of a video. One preview is made at a time, so a share of many
// pictures never holds several of them decoded at once.

import { isHeicMimeType, sniffIsHeicFile } from './codecs/heicCodec';
import { fitWithin } from './codecs/downscaleRgba';
import { frameReady, inPage } from '../dom';
import { isWebKit } from '../user-agent';
import { startsAfterMetadata } from './videoLoop';

/**
 * - `image`: drawn by the webview from the file itself;
 * - `heic`: decoded into a small JPEG first;
 * - `video`: a still frame, when one can be had;
 * - `none`: a file icon with the name.
 */
export type PreviewKind = 'image' | 'heic' | 'video' | 'none';

/** The kind a file's type names; undefined when only its bytes can tell. */
export const kindFromType = (type: string): PreviewKind | undefined => {
  const mime = type.split(';')[0].trim().toLowerCase();
  if (isHeicMimeType(mime)) return 'heic';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  // Empty, generic or another type: apps sharing a HEIC often say so.
  return undefined;
};

/** Whether a file is a HEIC by its bytes; a file that can't be read is not. */
export const isHeicOrNot = async (
  file: Blob,
  sniff: (file: Blob) => Promise<boolean> = sniffIsHeicFile
): Promise<boolean> => {
  try {
    return await sniff(file);
  } catch {
    return false;
  }
};

/** The kind of a file, from its type, else from its first bytes. */
export const previewKind = async (
  file: Blob,
  sniff: (file: Blob) => Promise<boolean> = sniffIsHeicFile
): Promise<PreviewKind> => {
  const kind = kindFromType(file.type);
  if (kind) return kind;
  return (await isHeicOrNot(file, sniff)) ? 'heic' : 'none';
};

/**
 * Runs jobs one after another, each starting once the one before has ended,
 * however it ended.
 */
export const createTurns = () => {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>): Promise<T> => {
    const run = chain.then(job);
    chain = run.catch(() => undefined);
    return run;
  };
};

/** The one line every preview that needs decoding waits in. */
export const previewTurn = createTurns();

/** The longest side of a preview, in pixels: enough for a sharp tile. */
export const PREVIEW_SIZE = 320;

const STILL_TIMEOUT_MS = 8000;

/** Whether the page may read back what an element loaded from `url`. */
const crossOriginFor = (url: string): string | null =>
  /^(blob|data):/i.test(url) ? null : 'anonymous';

/**
 * A small JPEG of a frame near a video's start, or a rejection when the webview
 * can't give one soon.
 */
export const videoStill = (url: string, maxSize = PREVIEW_SIZE): Promise<Blob> => {
  const video = document.createElement('video');
  const still = () =>
    new Promise<Blob>((resolve, reject) => {
      let settled = false;
      let timer = 0;
      const finish = (blob?: Blob, error?: Error) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        video.removeAttribute('src');
        video.load();
        if (blob) resolve(blob);
        else reject(error ?? new Error('no still frame'));
      };
      timer = window.setTimeout(
        () => finish(undefined, new Error('the still frame took too long')),
        STILL_TIMEOUT_MS
      );
      video.muted = true;
      video.playsInline = true;
      // Where it must, only the metadata (see `startsAfterMetadata`): the seek
      // below still loads the frame.
      video.preload = startsAfterMetadata() ? 'metadata' : 'auto';
      const crossOrigin = crossOriginFor(url);
      if (crossOrigin) video.crossOrigin = crossOrigin;
      video.addEventListener('error', () => finish(undefined, new Error('the video did not load')));
      let asked = false;
      let told: () => void = () => undefined;
      const shown = new Promise<void>((seen) => {
        told = seen;
      });
      video.addEventListener('loadedmetadata', () => {
        asked = true;
        // Told of the frame moved to; one shown before that is soon followed by it.
        if ('requestVideoFrameCallback' in video) video.requestVideoFrameCallback(told);
        // A frame a little in: the very first is often black. Android loads no
        // frame of a video that neither plays nor is moved, whatever `preload`
        // says, so one whose length is not known is played (muted) for its first.
        const at = Number.isFinite(video.duration) ? Math.min(0.5, video.duration / 2) : 0;
        if (at > 0) video.currentTime = at;
        else video.play().catch(() => undefined);
      });
      const draw = () => {
        if (settled) return;
        const { videoWidth, videoHeight } = video;
        const { width, height } = fitWithin(videoWidth, videoHeight, maxSize);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish(undefined, new Error('no canvas'));
          return;
        }
        ctx.drawImage(video, 0, 0, width, height);
        canvas.toBlob(
          (blob) => finish(blob ?? undefined, new Error('the frame could not be kept')),
          'image/jpeg',
          0.85
        );
      };
      let begun = false;
      const begin = () => {
        if (settled || begun || !asked || video.seeking) return;
        if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
        if (!video.videoWidth || !video.videoHeight) {
          finish(undefined, new Error('the video has no picture'));
          return;
        }
        begun = true;
        // Android says that the data is there up to a tenth of a second before the
        // video draws it.
        frameReady(video, shown)
          .then(draw)
          .catch((error) =>
            finish(undefined, error instanceof Error ? error : new Error(String(error)))
          );
      };
      ['loadeddata', 'seeked', 'canplay'].forEach((name) => video.addEventListener(name, begin));
      video.src = url;
    });
  // Only WebKit needs the video in the page to draw it. Unseen there, Android
  // does not load it.
  return isWebKit() ? inPage(video, still) : still();
};
