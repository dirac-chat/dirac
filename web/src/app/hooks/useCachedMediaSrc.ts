import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useMediaClient } from './useMediaClient';
import { useMediaAuthentication } from './useMediaAuthentication';
import { askForPicture, usePictureHeld } from '../state/hooks/picturesHeld';
import { PackImage } from '../plugins/custom-emoji/types';
import { getRegisteredPackMedia, subscribePackMedia } from '../utils/media/packMediaRegistry';
import { packSourceSize } from '../utils/media/packMediaSource';
import { observeIntersection, packScrollRoot } from '../utils/media/packMediaVisibility';
import { MAX_UNREFERENCED_ENTRY_BYTES } from '../utils/pack-media-store';
import {
  demandPackResource,
  getPackResource,
  packResourceKey,
  retryPackResource,
  subscribePackResource,
  retainPackUrls,
} from '../utils/media/packMediaResource';

export { observeIntersection, selectCachedMediaSrc } from '../utils/media/packMediaVisibility';
export type UseCachedMediaSrcOptions = {
  /**
   * False for something sent to be looked at (a sticker, a picture in a text)
   * where that waits for a press, by `useRoomMediaAutoLoad`. Emoji and the
   * pictures of packs are a part of the text or of the app, and wait only where
   * all pictures do (`usePictureHeld`).
   */
  autoLoad?: boolean;
  mimeType?: string;
  eager?: boolean;
  info?: PackImage['info'];
  size?: number;
  persist?: boolean;
  previewAnimation?: boolean;
};
export type UseCachedMediaSrcResult = {
  src: string | undefined;
  poster?: string;
  error: boolean;
  ref: (element: Element | null) => void;
  load: () => void;
  onError: (src: string) => void;
};
const subscribeMotion = (listener: () => void) => {
  const query = window.matchMedia('(prefers-reduced-motion: reduce)');
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
};
const reducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
export const useReducedMotion = () =>
  useSyncExternalStore(subscribeMotion, reducedMotion, () => false);

export const useCachedMediaSrc = (
  mxcUrl: string | undefined,
  opts?: UseCachedMediaSrcOptions
): UseCachedMediaSrcResult => {
  const mx = useMediaClient();
  const authentication = useMediaAuthentication();
  const registered = useSyncExternalStore(
    subscribePackMedia,
    useCallback(() => getRegisteredPackMedia(mxcUrl), [mxcUrl])
  );
  const infoKey = JSON.stringify(opts?.info ?? registered ?? {});
  // Every displayed pack-style image persists by default, including reactions
  // and inline emoji from packs this session never loaded: those were the
  // images re-downloaded on every launch. Unreferenced entries age out of the
  // store a week after their last use.
  const persist = opts?.persist ?? true;
  const persistLimit = registered ? undefined : MAX_UNREFERENCED_ENTRY_BYTES;
  const reduced = useReducedMotion();
  const [requested, setRequested] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const manual = requested === mxcUrl && !!mxcUrl;
  // Nothing is loaded or shown then, also when this device has it.
  const held = usePictureHeld(mxcUrl) && !manual;
  const animate = !reduced || !!opts?.previewAnimation || manual;
  const allowNetwork = opts?.autoLoad !== false || manual;
  const requestAnimation = !!opts?.previewAnimation && allowNetwork;
  const size = packSourceSize(
    opts?.size ?? 64,
    typeof window === 'undefined' ? 1 : window.devicePixelRatio
  );
  const eager = opts?.eager ?? false;
  const [visible, setVisible] = useState(eager);
  const [near, setNear] = useState(eager);
  const observer = useRef<(() => void) | null>(null);
  const ref = useCallback(
    (element: Element | null) => {
      observer.current?.();
      observer.current = null;
      if (element && !eager) {
        const root = packScrollRoot(element);
        const stopVisible = observeIntersection(root, element, setVisible);
        const stopNear = observeIntersection(root, element, setNear, '600px 0px');
        observer.current = () => {
          stopVisible();
          stopNear();
        };
      }
    },
    [eager]
  );
  useEffect(() => () => observer.current?.(), []);
  const key = packResourceKey(mx, mxcUrl, size, authentication);
  const snapshot = useSyncExternalStore(
    useCallback((listener) => subscribePackResource(key, listener), [key]),
    useCallback(() => getPackResource(key), [key])
  );
  const token = useRef(Symbol('pack consumer'));
  const release = useRef<(() => void) | undefined>(undefined);
  useEffect(
    () => () => {
      release.current?.();
      release.current = undefined;
    },
    [key]
  );
  useEffect(() => {
    if (held) {
      release.current?.();
      release.current = undefined;
      return;
    }
    if (!mxcUrl?.startsWith('mxc://')) return;
    release.current = demandPackResource(key, token.current, {
      mx,
      mxc: mxcUrl,
      near: near || eager,
      visible: visible || eager,
      options: {
        info: JSON.parse(infoKey),
        size,
        animate,
        authentication,
        persist,
        persistLimit,
        allowNetwork,
        manual: manual || requestAnimation,
        retry: attempt > 0,
      },
    });
  }, [
    key,
    mx,
    mxcUrl,
    infoKey,
    size,
    animate,
    authentication,
    persist,
    persistLimit,
    allowNetwork,
    manual,
    requestAnimation,
    near,
    visible,
    eager,
    attempt,
    held,
  ]);
  const load = useCallback(() => {
    if (held && mxcUrl) askForPicture(mxcUrl);
    setRequested(mxcUrl);
    setAttempt((value) => value + 1);
    retryPackResource(key);
  }, [key, mxcUrl, held]);
  const onError = useCallback((src: string) => retryPackResource(key, src), [key]);
  // Visibility controls animation, not whether a ready static image can render.
  const ready =
    snapshot.animated &&
    (!animate || (!visible && !eager) || (snapshot.oversized && !manual && !requestAnimation))
      ? snapshot.poster
      : snapshot.src ?? snapshot.poster;
  const src = held ? undefined : ready;
  const poster = held ? undefined : snapshot.poster;
  useEffect(() => retainPackUrls(key, token.current, [src, poster]), [key, src, poster]);
  return { src, poster, error: !held && snapshot.error && !src, ref, load, onError };
};
