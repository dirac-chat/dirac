/**
 * The one owner of the object URLs pictures are shown by.
 *
 * An object URL that is revoked while an element still uses it breaks that
 * element the next time the element loads it: a lazy image that comes into
 * view, a row mounted again, a viewer opened on it. So no cache and no view
 * revokes one itself. Caches keep the Blob; a view asks here for its URL
 * (`objectUrlFor`) and holds it while it is mounted (`holdObjectUrl`, or
 * `useObjectUrl`). A URL nobody holds is revoked a while after its last
 * holder let go, which leaves a row that is mounted again in the meantime
 * the same URL, loaded already.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

/** How long a URL nobody holds lives on. */
export const OBJECT_URL_GRACE_MS = 5_000;

type Entry = {
  blob: Blob;
  url: string;
  holders: number;
  sweep?: ReturnType<typeof setTimeout>;
};

const byBlob = new WeakMap<Blob, Entry>();
const byUrl = new Map<string, Entry>();

const revoke = (entry: Entry) => {
  clearTimeout(entry.sweep);
  byUrl.delete(entry.url);
  byBlob.delete(entry.blob);
  URL.revokeObjectURL(entry.url);
};

const scheduleSweep = (entry: Entry) => {
  clearTimeout(entry.sweep);
  // eslint-disable-next-line no-param-reassign
  entry.sweep = setTimeout(() => {
    // eslint-disable-next-line no-param-reassign
    entry.sweep = undefined;
    if (entry.holders === 0 && byUrl.get(entry.url) === entry) revoke(entry);
  }, OBJECT_URL_GRACE_MS);
};

/**
 * The object URL of `blob`: the same one for as long as anyone holds it. One
 * made here and never held is revoked after `OBJECT_URL_GRACE_MS`.
 */
export const objectUrlFor = (blob: Blob): string => {
  const known = byBlob.get(blob);
  if (known) return known.url;
  const entry: Entry = { blob, url: URL.createObjectURL(blob), holders: 0 };
  byBlob.set(blob, entry);
  byUrl.set(entry.url, entry);
  scheduleSweep(entry);
  return entry.url;
};

/**
 * Keeps `url` alive until the returned function is called. A URL this module
 * did not make (a plain address, a host's file) is left alone.
 */
export const holdObjectUrl = (url: string): (() => void) => {
  const entry = byUrl.get(url);
  if (!entry) return () => undefined;
  entry.holders += 1;
  clearTimeout(entry.sweep);
  entry.sweep = undefined;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    entry.holders -= 1;
    if (entry.holders === 0) scheduleSweep(entry);
  };
};

export type DecodedImageDimensions = {
  width: number;
  height: number;
};

/**
 * Rejects when the page cannot draw `blob` as a picture (bytes cut short, or
 * no picture at all), so that a view never shows a broken image: it is
 * decoded once off screen, by the very URL a view shows it by, whose decoded
 * picture the browser then keeps for that view. Returns the decoded natural
 * dimensions when available.
 */
export const imageDecodes = async (blob: Blob): Promise<DecodedImageDimensions | undefined> => {
  if (typeof Image === 'undefined') return undefined;
  const image = new Image();
  image.src = objectUrlFor(blob);
  try {
    await image.decode();
    return { width: image.naturalWidth, height: image.naturalHeight };
  } catch {
    throw new Error('Image could not be decoded');
  }
};

/** Whether `url` is an object URL of this module that still loads. */
export const objectUrlAlive = (url: string): boolean => byUrl.has(url);

/** The Blob behind an object URL of this module, while it lives. */
export const blobOfObjectUrl = (url: string): Blob | undefined => byUrl.get(url)?.blob;

/** Whether any mounted view currently holds an object URL for `blob`. */
export const isBlobHeld = (blob: Blob): boolean => (byBlob.get(blob)?.holders ?? 0) > 0;

/** How many object URLs live, and how many of them are held. */
export const objectUrlStats = () => {
  let held = 0;
  byUrl.forEach((entry) => {
    if (entry.holders > 0) held += 1;
  });
  return { live: byUrl.size, held };
};

/**
 * The object URL of `blob` for as long as the calling component is mounted
 * with it. The URL is made while rendering (the same for the same Blob, so a
 * render React throws away leaves nothing behind but a URL the sweep
 * revokes) and held from the commit on.
 */
export const useObjectUrl = (blob: Blob | undefined): string | undefined => {
  // Made again if the one made while rendering went before the commit held
  // it (a render that took longer than the grace).
  const [renewal, setRenewal] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const url = useMemo(() => (blob ? objectUrlFor(blob) : undefined), [blob, renewal]);
  useLayoutEffect(() => {
    if (!url) return undefined;
    if (!objectUrlAlive(url)) {
      setRenewal((value) => value + 1);
      return undefined;
    }
    return holdObjectUrl(url);
  }, [url]);
  return url;
};

/**
 * The address an image shows `next` by, changed only once the picture at the
 * new address has decoded. Chromium paints nothing in an image whose address
 * changed until the new picture is decoded, so swapping at once leaves the
 * place empty for a frame or more (longer on a busy machine); here the
 * picture shown stays, and stays alive, until its replacement can be drawn
 * at once. A first picture shows at once, and none (`undefined`) at once.
 * A picture that does not decode is shown all the same, so that the image's
 * own error handling sees it.
 */
export const useSwapWhenDecoded = (next: string | undefined): string | undefined => {
  const [shown, setShown] = useState(next);
  // The off-screen image that decoded the next picture, kept until the
  // shown image has taken it over.
  const decodedRef = useRef<HTMLImageElement>(undefined);
  const painted = next === undefined || shown === undefined ? next : shown;
  useEffect(() => {
    if (next === painted) {
      if (shown !== next) setShown(next);
      return undefined;
    }
    let live = true;
    const image = new Image();
    image.src = next as string;
    const swap = () => {
      if (!live) return;
      decodedRef.current = image;
      setShown(next);
    };
    image.decode().then(swap, swap);
    return () => {
      live = false;
    };
  }, [next, painted, shown]);
  // The picture shown is kept alive while it shows, also after its Blob went
  // from the view that made its address.
  useLayoutEffect(() => (painted ? holdObjectUrl(painted) : undefined), [painted]);
  return painted;
};
