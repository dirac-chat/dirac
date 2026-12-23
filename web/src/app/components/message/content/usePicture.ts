import { useCallback, useEffect, useRef, useState } from 'react';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { useMediaRetry } from '../../../hooks/useMediaRetry';
import { downloadDecryptedMedia, downloadMedia } from '../../../utils/matrix';
import {
  buildMediaCacheKey,
  getCachedMedia,
  invalidateCachedMedia,
  loadCachedMedia,
} from '../../../utils/media-cache';
import { ASSEMBLE_LIMIT, MediaClient } from '../../../utils/media/mediaClient';
import { maybeDecodeHeicForDisplay } from '../../../utils/media/codecs/heicCodec';
import { receivedImage } from '../../../utils/media/receivedMedia';
import {
  DecodedImageDimensions,
  holdObjectUrl,
  imageDecodes,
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
  MediaKind,
  diagnostics,
  mediaFailureCause,
  mediaFailureLasting,
} from '../../../utils/diagnostics';
import { FALLBACK_MIMETYPE } from '../../../utils/mimeTypes';

/** A file a picture can be shown from. */
export type PictureFile = {
  src: string;
  encInfo?: EncryptedAttachmentInfo;
  mimeType?: string;
  /** Made small, by the sender or the homeserver: it is shown as it is. */
  small: boolean;
};

type LoadedPicture = {
  blob: Blob;
  size?: DecodedImageDimensions;
  small: boolean;
};

type PictureFailure = ReturnType<typeof mediaFailureCause>;

/** Where a picture stands while none is there to show. */
type PictureWait =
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

const cacheKey = ({ src, mimeType, encInfo }: PictureFile) =>
  buildMediaCacheKey({ url: src, mimeType, encInfo });
const poolOf = ({ small }: PictureFile) => (small ? 'thumbnail' : 'full');

/** The first of `files` that can be drawn without loading anything. */
const pictureAtHand = (files: PictureFile[]): LoadedPicture | undefined => {
  for (let index = 0; index < files.length; index += 1) {
    const bytes = getCachedMedia(poolOf(files[index]), cacheKey(files[index]));
    const picture = bytes && looked.get(bytes);
    if (picture) return picture;
  }
  return undefined;
};

const loadPicture = async (mx: MediaClient, file: PictureFile): Promise<LoadedPicture> => {
  const { src, encInfo, mimeType = FALLBACK_MIMETYPE, small } = file;
  const key = cacheKey(file);
  const bytes = await loadCachedMedia(poolOf(file), key, async () => {
    const token = mx.getAccessToken();
    return maybeDecodeHeicForDisplay(
      encInfo
        ? await downloadDecryptedMedia(src, mimeType, encInfo, token, ASSEMBLE_LIMIT)
        : await downloadMedia(src, token, undefined, ASSEMBLE_LIMIT)
    );
  });
  const known = looked.get(bytes);
  if (known) return known;
  const blob = await receivedImage(bytes);
  const letGo = holdObjectUrl(objectUrlFor(blob));
  try {
    const picture = { blob, size: await imageDecodes(blob), small };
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

type PictureState = {
  picture?: LoadedPicture;
  /** The files it is the picture of. */
  from?: string;
  /** Why the last try failed, of which files and which one it was. */
  failure?: { cause: PictureFailure; from: string; round: number };
};

/**
 * The picture in the first of `files` that has one, loaded while `load` is
 * set. One that is at hand shows in the first frame. A picture stays until the
 * next one is there.
 */
export const usePicture = (
  files: PictureFile[],
  {
    wanted,
    load,
    onScreen,
    kind,
  }: {
    /** It may show: it is shown at once where it is at hand. */
    wanted: boolean;
    /** Its turn to be loaded has come. */
    load: boolean;
    onScreen: boolean;
    kind: MediaKind;
  }
) => {
  const mx = useMediaClient();
  const from = JSON.stringify(files);
  const [state, setState] = useState<PictureState>(() => ({
    from,
    picture: wanted ? pictureAtHand(files) : undefined,
  }));
  const [round, setRound] = useState(0);
  const { picture } = state;
  const failure = state.failure?.from === from ? state.failure : undefined;
  const lasting = !!failure && mediaFailureLasting(failure.cause);
  const spent = failure?.round === round;

  const again = useCallback(() => setRound((value) => value + 1), []);
  const retry = useMediaRetry(from, again, () => !!failure && !lasting);

  const now = useRef({ files, retry, onScreen });
  now.current = { files, retry, onScreen };

  const failed = useCallback(
    (cause: PictureFailure) => {
      setState((last) => ({ ...last, failure: { cause, from, round } }));
      if (!mediaFailureLasting(cause)) now.current.retry.schedule();
    },
    [from, round]
  );

  const there = state.from === from && !!picture;
  const toLoad = load && files.length > 0 && !there && !spent;
  useEffect(() => {
    if (!toLoad) return undefined;
    let live = true;
    const ended = pictureLoadStarted(now.current.onScreen);

    /** Tries the files in turn. Only a file that is no good hands on to the next. */
    const tryFrom = async (index: number): Promise<LoadedPicture> => {
      const file = now.current.files[index];
      try {
        return await loadPicture(mx, file);
      } catch (error) {
        const cause = mediaFailureCause(error);
        const noGood = mediaFailureLasting(cause) || cause === 'undecodable' || cause === 'decrypt';
        // A homeserver can fail at making a small copy alone, again and again.
        const stuck = cause !== 'network' && now.current.retry.tries > 0;
        if (live && index + 1 < now.current.files.length && (noGood || stuck)) {
          return tryFrom(index + 1);
        }
        throw error;
      }
    };

    tryFrom(0)
      .then(
        (loaded) => {
          if (!live) return;
          diagnostics.mediaLoaded(kind);
          const { tries, reset } = now.current.retry;
          if (tries > 0) diagnostics.mediaHealed(kind, tries);
          reset();
          setState({ from, picture: loaded });
        },
        (error) => {
          if (!live) return;
          const cause = mediaFailureCause(error);
          diagnostics.mediaFailed(kind, cause, now.current.retry.tries);
          failed(cause);
        }
      )
      .finally(ended);
    return () => {
      live = false;
      ended();
    };
  }, [mx, from, toLoad, kind, failed]);

  /** An element was given the picture and could not show it. */
  const broken = useCallback(() => {
    diagnostics.imageBroken(kind, 'undecodable');
    now.current.files.forEach((file) => invalidateCachedMedia(cacheKey(file)));
    setState((last) => ({ ...last, picture: undefined }));
    failed('undecodable');
  }, [kind, failed]);

  const askAgain = useCallback(() => {
    now.current.retry.reset();
    setState((last) => ({ ...last, failure: undefined }));
    again();
  }, [again]);

  let wait: PictureWait = 'loading';
  if (files.length === 0) wait = 'failed';
  else if (failure?.cause === 'too-large') wait = 'too-large';
  else if (failure?.cause === 'not-a-picture') wait = 'no-picture';
  else if (lasting) wait = 'failed';
  else if (failure && retry.disconnected) wait = 'offline';
  else if (failure) wait = retry.exhausted && spent ? 'failed' : 'again';

  return { picture, wait, askAgain, broken };
};

/** What large pictures were made smaller to, for as long as they are there. */
const reduced = new WeakMap<Blob, { blob: Blob; shape: InlinePreviewShape }>();

/** How long a tile keeps its size before a picture is made for it. */
const SETTLED_MS = 300;

/** The size of `element` in the pixels of the screen, once it is settled. */
const useSettledBox = (element: Element | null, wanted: boolean): InlinePreviewBox | undefined => {
  const [box, setBox] = useState<InlinePreviewBox>();

  useEffect(() => {
    if (!element || !wanted) return undefined;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      const next = resolveInlinePreviewBox(width, height);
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
    // The window went to a screen with other pixels.
    window.addEventListener('resize', settle);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener('resize', settle);
    };
  }, [element, wanted]);

  return box;
};

/**
 * What the tile `element` draws of a picture: a large one in a copy made for
 * its size, once that is made. A tile that grew gets another.
 */
export const useTilePicture = (
  picture: LoadedPicture | undefined,
  element: Element | null,
  { name, animated }: { name: string; animated: boolean }
): Blob | undefined => {
  const [, setMade] = useState<Blob>();
  const large =
    picture &&
    !picture.small &&
    !animated &&
    isOversizedInlineImage(picture.size?.width, picture.size?.height)
      ? picture
      : undefined;
  const box = useSettledBox(element, !!large);

  useEffect(() => {
    if (!large?.size || !box) return undefined;
    const { blob, size } = large;
    const known = reduced.get(blob);
    if (known && inlinePreviewSufficient(known.shape, box)) return undefined;
    let live = true;
    const cancel = queueReduction(async () => {
      const made = await downscaleInlineImage(blob, {
        sourceKind: 'full',
        mimeType: blob.type,
        body: name,
        naturalWidth: size.width,
        naturalHeight: size.height,
        box,
      });
      const { width = size.width, height = size.height } = made;
      reduced.set(blob, {
        blob: made.blob,
        shape: { width, height, natural: size, madeFor: box },
      });
      if (live) setMade(made.blob);
    });
    return () => {
      live = false;
      cancel();
    };
  }, [large, box, name]);

  return (large && reduced.get(large.blob)?.blob) ?? picture?.blob;
};

/** The address `blob` is shown by; the last one stays until the next can be drawn. */
export const useShownAddress = (blob: Blob | undefined): string | undefined =>
  useSwapWhenDecoded(useObjectUrl(blob));
