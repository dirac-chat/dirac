import { useCallback, useEffect, useRef, useState } from 'react';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { useMediaRetry } from '../../../hooks/useMediaRetry';
import { downloadDecryptedMedia, downloadMedia } from '../../../utils/matrix';
import {
  buildMediaCacheKey,
  cacheMedia,
  getCachedMedia,
  invalidateCachedMedia,
  loadCachedMedia,
} from '../../../utils/media-cache';
import { MediaClient } from '../../../utils/media/mediaClient';
import { maybeDecodeHeicForDisplay } from '../../../utils/media/codecs/heicCodec';
import { receivedImage } from '../../../utils/media/receivedMedia';
import {
  DecodedImageDimensions,
  holdObjectUrl,
  imageDecodes,
  objectUrlAlive,
  objectUrlFor,
  useObjectUrl,
  useSwapWhenDecoded,
} from '../../../utils/media/objectUrls';
import { pictureLoadStarted, queueReduction } from '../../../utils/media/pictureLoadOrder';
import {
  InlinePreviewBox,
  InlinePreviewShape,
  downscaleInlineImage,
  inlinePreviewSufficient,
  isOversizedInlineImage,
  resolveInlinePreviewBox,
} from '../../../utils/media/downscaleInlineImage';
import {
  MediaFailureCause,
  MediaKind,
  diagnostics,
  mediaFailureCause,
  mediaFailureLasting,
} from '../../../utils/diagnostics';
import { FALLBACK_MIMETYPE } from '../../../utils/mimeTypes';
import { PictureFile, givesWay } from './pictureFiles';

type LoadedPicture = {
  file: PictureFile;
  blob: Blob;
  size?: DecodedImageDimensions;
  /** Set where this is a copy made here, for a tile of some size, of a large picture. */
  shape?: InlinePreviewShape;
};

type Reduction = { blob: Blob; shape: InlinePreviewShape };

/** Where a picture stands while none is there to show. */
export type PictureWait =
  /** Its turn has not come. */
  | 'queued'
  /** On its way for the first time. */
  | 'loading'
  /** It did not come, and is tried again by itself. */
  | 'again'
  /** It did not come, and will once the account has a connection. */
  | 'offline'
  /** Only the person can try again. */
  | 'failed'
  | 'too-large'
  | 'no-picture';

/** The files looked at already, by the bytes the cache keeps: shown again, they are drawn at once. */
const looked = new WeakMap<Blob, LoadedPicture>();

/** What large pictures were made smaller to, by the picture and by the copy. */
const reduced = new WeakMap<Blob, Reduction>();
const shapes = new WeakMap<Blob, InlinePreviewShape>();

/** The pictures whose smaller copy could not be drawn. They are shown as they are. */
const unreduced = new Set<string>();

const cacheKey = ({ src, mimeType, encInfo }: PictureFile, scope?: string) =>
  buildMediaCacheKey({ url: src ?? '', mimeType, encInfo, scope });
const reducedKey = (file: PictureFile, { width, height }: InlinePreviewBox) =>
  cacheKey(file, `for ${width}x${height}`);
const poolOf = ({ kind }: PictureFile) => (kind === 'whole' ? 'full' : 'thumbnail');
const mediaKind = ({ kind }: PictureFile): MediaKind => (kind === 'whole' ? 'image' : 'thumbnail');

/** The first of `files` that can be drawn without loading anything. */
const pictureAtHand = (files: PictureFile[]): LoadedPicture | undefined => {
  for (let index = 0; index < files.length; index += 1) {
    const bytes = getCachedMedia(poolOf(files[index]), cacheKey(files[index]));
    const picture = bytes && looked.get(bytes);
    if (picture) return picture;
  }
  return undefined;
};

/** Loads a file; in place of a large one, the copy made for a tile of `box` before, if it is kept. */
const loadPicture = async (
  mx: MediaClient,
  file: PictureFile,
  box: InlinePreviewBox | undefined
): Promise<LoadedPicture> => {
  const { src, encInfo, mimeType = FALLBACK_MIMETYPE } = file;
  if (!src) throw new Error('Invalid media URL');
  const key = cacheKey(file);
  const made =
    box && !unreduced.has(key) ? getCachedMedia('thumbnail', reducedKey(file, box)) : undefined;
  const shape = made && shapes.get(made);
  if (shape) return { file, blob: made, shape };

  const bytes = await loadCachedMedia(poolOf(file), key, async () => {
    const token = mx.getAccessToken();
    return maybeDecodeHeicForDisplay(
      encInfo
        ? await downloadDecryptedMedia(src, mimeType, encInfo, token)
        : await downloadMedia(src, token)
    );
  });
  const known = looked.get(bytes);
  if (known) return known;
  const blob = await receivedImage(bytes);
  const letGo = holdObjectUrl(objectUrlFor(blob));
  try {
    const picture = { file, blob, size: await imageDecodes(blob) };
    looked.set(bytes, picture);
    return picture;
  } catch (error) {
    // Cut short on its way, it may be: the next try asks for it anew.
    invalidateCachedMedia(key);
    throw error;
  } finally {
    letGo();
  }
};

/** Makes a copy of a large picture that is sharp in a tile of `box`. */
const reduce = async (
  { file, blob, size }: LoadedPicture,
  name: string,
  box: InlinePreviewBox
): Promise<Blob | undefined> => {
  const known = reduced.get(blob);
  // Made meanwhile, for another tile with the same picture.
  if (known && inlinePreviewSufficient(known.shape, box)) return known.blob;
  const made = await downscaleInlineImage(blob, {
    sourceKind: 'full',
    mimeType: file.mimeType ?? blob.type,
    body: name,
    naturalWidth: size?.width,
    naturalHeight: size?.height,
    box,
  });
  const { width, height } = made;
  if (!made.downscaled || !width || !height) return undefined;
  const shape = { width, height, natural: size, madeFor: box };
  cacheMedia('thumbnail', reducedKey(file, box), made.blob);
  shapes.set(made.blob, shape);
  reduced.set(blob, { blob: made.blob, shape });
  return made.blob;
};

const isLarge = ({ size, shape }: LoadedPicture): boolean =>
  !!shape || isOversizedInlineImage(size?.width, size?.height);

/** How long a tile keeps its size before what it shows is judged by it. */
const SETTLED_MS = 300;

const boxOf = (element: Element | null): InlinePreviewBox | undefined => {
  const { clientWidth = 0, clientHeight = 0 } = element ?? {};
  // One that is not laid out has no size to go by.
  return clientWidth > 0 && clientHeight > 0
    ? resolveInlinePreviewBox(clientWidth, clientHeight)
    : undefined;
};

/** The size of `element` in the pixels of the screen, once it is settled. */
const useSettledBox = (element: Element | null, wanted: boolean): InlinePreviewBox | undefined => {
  const [box, setBox] = useState<InlinePreviewBox>();

  useEffect(() => {
    if (!element || !wanted) return undefined;
    const measure = () => {
      const next = boxOf(element);
      if (!next) return;
      setBox((last) => (last?.width === next.width && last.height === next.height ? last : next));
    };
    measure();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      clearTimeout(timer);
      timer = setTimeout(measure, SETTLED_MS);
    };
    const observer = new ResizeObserver(settle);
    observer.observe(element);
    // The window went to a screen with other pixels, or was zoomed.
    const pixels = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    pixels.addEventListener('change', settle);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      pixels.removeEventListener('change', settle);
    };
    // A box for other pixels is looked out for with those.
  }, [element, wanted, box]);

  return box;
};

type PictureOptions = {
  /** It may show: it is shown at once where it is at hand. */
  wanted: boolean;
  /** Its turn to be loaded has come. */
  load: boolean;
  onScreen: boolean;
  /** Where it is shown. A large picture is drawn there from a copy made for its size. */
  tile?: Element | null;
  /** Its name, which tells some pictures that move. */
  name?: string;
  /** It moves, and no copy of it is made. */
  animated?: boolean;
};

/** Which file is tried, and why the last try of it failed. */
type Progress = { from: string; at: number; failure?: { cause: MediaFailureCause; round: number } };

/**
 * The picture that `files` give: the first one, or where that gives way the
 * next. It is loaded while `load` is set, and one that is at hand shows in the
 * first frame. A picture stays until the next one is there.
 */
export const usePicture = (
  files: PictureFile[],
  { wanted, load, onScreen, tile = null, name = '', animated = false }: PictureOptions
) => {
  const mx = useMediaClient();
  const from = JSON.stringify(files);
  const [loaded, setLoaded] = useState(() => {
    const picture = wanted ? pictureAtHand(files) : undefined;
    return picture && { from, picture };
  });
  const [progress, setProgress] = useState<Progress>({ from, at: 0 });
  const { at, failure } = progress.from === from ? progress : { at: 0, failure: undefined };
  const [round, setRound] = useState(0);
  const [, setMade] = useState<Blob>();
  const picture = loaded?.picture;
  const spent = failure?.round === round;

  const large = !animated && !!tile && picture?.file.kind === 'whole' && isLarge(picture);
  const box = useSettledBox(tile, large);

  const again = useCallback(() => setRound((value) => value + 1), []);
  const hopeless = failure?.cause === 'too-large' || failure?.cause === 'not-a-picture';
  const retry = useMediaRetry(`${from} ${at}`, again, () => spent && !hopeless);

  const now = useRef({ files, retry, onScreen, tile, animated });
  now.current = { files, retry, onScreen, tile, animated };

  const failed = useCallback(
    (cause: MediaFailureCause) => {
      setProgress({ from, at, failure: { cause, round } });
      if (!mediaFailureLasting(cause)) now.current.retry.schedule();
    },
    [from, at, round]
  );

  useEffect(() => {
    // Asked for again later, it is tried anew.
    if (!wanted) setProgress((last) => (last.failure ? { ...last, failure: undefined } : last));
  }, [wanted]);

  // A copy kept without its picture was made for a smaller tile: the picture is needed again.
  const outgrown = !!picture?.shape && !!box && !inlinePreviewSufficient(picture.shape, box);
  const there = loaded?.from === from && !outgrown;
  const toLoad = load && at < files.length && !there && !spent;
  useEffect(() => {
    if (!toLoad) return undefined;
    let live = true;
    const file = now.current.files[at];
    const ended = pictureLoadStarted(now.current.onScreen);
    const place =
      file.kind === 'whole' && !now.current.animated ? boxOf(now.current.tile) : undefined;
    loadPicture(mx, file, place)
      .then(
        (next) => {
          if (!live) return;
          diagnostics.mediaLoaded(mediaKind(file));
          const { tries, reset } = now.current.retry;
          if (tries > 0) diagnostics.mediaHealed(mediaKind(file), tries);
          reset();
          setProgress({ from, at });
          setLoaded({ from, picture: next });
        },
        (error) => {
          if (!live) return;
          const cause = mediaFailureCause(error);
          if (givesWay(file, cause)) {
            setProgress({ from, at: at + 1 });
            return;
          }
          diagnostics.mediaFailed(mediaKind(file), cause, now.current.retry.tries);
          failed(cause);
        }
      )
      .finally(ended);
    return () => {
      live = false;
      ended();
    };
  }, [mx, from, at, toLoad, failed]);

  const whole = large && !picture.shape && !unreduced.has(cacheKey(picture.file));
  const toReduce = whole ? picture : undefined;
  useEffect(() => {
    if (!toReduce || !box) return undefined;
    const known = reduced.get(toReduce.blob);
    if (known && inlinePreviewSufficient(known.shape, box)) return undefined;
    let live = true;
    // Also made if the tile goes before its turn: the picture then shows from it the next time.
    queueReduction(async () => {
      const made = await reduce(toReduce, name, box);
      if (live) setMade(made);
    });
    return () => {
      live = false;
    };
  }, [toReduce, box, name]);

  const drawn = (toReduce && reduced.get(toReduce.blob)?.blob) ?? picture?.blob;
  const isReduced = !!picture?.shape || drawn !== picture?.blob;

  /** An element was given the picture by the address `src` and could not show it. */
  const broken = useCallback(
    (src: string) => {
      if (!picture) return;
      const { file } = picture;
      const revoked = !objectUrlAlive(src);
      diagnostics.imageBroken(mediaKind(file), revoked ? 'revoked' : 'undecodable');
      const { files: all, retry: tries } = now.current;
      const next = all.indexOf(file) + 1;
      if (isReduced && !revoked) {
        // Only the copy is at fault: the picture itself is shown.
        unreduced.add(cacheKey(file));
        if (picture.shape) setLoaded(undefined);
        else setMade(undefined);
        again();
        return;
      }
      setLoaded(undefined);
      if (file.kind === 'copy' && next > 0) {
        tries.reset();
        setProgress({ from, at: next });
        return;
      }
      invalidateCachedMedia(cacheKey(file));
      failed('undecodable');
    },
    [picture, isReduced, from, failed, again]
  );

  const askAgain = useCallback(() => {
    const { files: all, retry: tries } = now.current;
    tries.reset();
    if (all[at]) invalidateCachedMedia(cacheKey(all[at]));
    setProgress({ from, at });
    again();
  }, [from, at, again]);

  let wait: PictureWait = load ? 'loading' : 'queued';
  if (!failure || !spent) wait = retry.tries > 0 ? 'again' : wait;
  else if (failure.cause === 'too-large') wait = 'too-large';
  else if (failure.cause === 'not-a-picture') wait = 'no-picture';
  else if (retry.disconnected) wait = 'offline';
  else wait = retry.waiting ? 'again' : 'failed';

  return {
    /** What is drawn of it. */
    drawn,
    wait,
    /** The last try failed, and no other is under way. */
    failed: !!failure && spent,
    /** It is shown, or on its way, from a small file. */
    small: (picture?.file ?? files[at])?.kind !== 'whole',
    askAgain,
    broken,
  };
};

/** The address `blob` is shown by; the last one stays until the next can be drawn. */
export const useShownAddress = (blob: Blob | undefined): string | undefined =>
  useSwapWhenDecoded(useObjectUrl(blob));
