import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useMatrixClient } from './useMatrixClient';
import { useMediaAuthentication } from './useMediaAuthentication';
import { PackImage } from '../plugins/custom-emoji/types';
import { getRegisteredPackMedia, subscribePackMedia } from '../utils/media/packMediaRegistry';
import { packSourceSize } from '../utils/media/packMediaSource';
import { loadPackMediaDisplay } from '../utils/media/loadPackMediaDisplay';
import { useOptionalRoom } from './useRoom';
import { useRoomMediaAutoLoad } from '../state/hooks/hiddenMedia';
import {
  observeIntersection,
  selectCachedMediaSrc,
  ResolvedObjectUrl,
} from '../utils/media/packMediaVisibility';

export { observeIntersection, selectCachedMediaSrc } from '../utils/media/packMediaVisibility';

export type UseCachedMediaSrcOptions = {
  autoLoad?: boolean;
  mimeType?: string;
  eager?: boolean;
  info?: PackImage['info'];
  size?: number;
  persist?: boolean;
  previewAnimation?: boolean;
  roomId?: string;
};
export type UseCachedMediaSrcResult = {
  src: string | undefined;
  error: boolean;
  ref: (element: Element | null) => void;
  load: () => void;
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
  const mx = useMatrixClient();
  const authentication = useMediaAuthentication();
  const room = useOptionalRoom();
  const autoLoad = useRoomMediaAutoLoad(opts?.roomId ?? room?.roomId ?? '');
  const registered = useSyncExternalStore(
    subscribePackMedia,
    useCallback(() => getRegisteredPackMedia(mxcUrl), [mxcUrl])
  );
  const info = opts?.info ?? registered;
  const persist = opts?.persist ?? registered !== undefined;
  const reduced = useReducedMotion();
  const [requested, setRequested] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const manual = requested === mxcUrl && !!mxcUrl;
  const animate = !reduced || !!opts?.previewAnimation || manual;
  const allowNetwork = (autoLoad && opts?.autoLoad !== false) || manual;
  // Hover/focus may upgrade a still preview while automatic loading is allowed.
  // It must not bypass the user's data-saving setting as an explicit click can.
  const requestAnimation = !!opts?.previewAnimation && allowNetwork;
  const size = packSourceSize(
    opts?.size ?? 64,
    typeof window === 'undefined' ? 1 : window.devicePixelRatio
  );
  const eager = opts?.eager ?? false;
  const [visible, setVisible] = useState(eager);
  const observer = useRef<(() => void) | null>(null);
  const ref = useCallback(
    (element: Element | null) => {
      observer.current?.();
      observer.current = null;
      if (element && !eager) observer.current = observeIntersection(null, element, setVisible);
    },
    [eager]
  );
  useEffect(() => () => observer.current?.(), []);
  const [resolved, setResolved] = useState<ResolvedObjectUrl>();
  const [error, setError] = useState(false);
  const infoKey = JSON.stringify(info ?? {});
  const key = JSON.stringify([mxcUrl, size, animate, authentication, infoKey]);
  useEffect(() => {
    let cancelled = false;
    setError(false);
    if (!mxcUrl?.startsWith('mxc://') || (!visible && !eager)) {
      setResolved(undefined);
      return undefined;
    }
    const run = async () => {
      const currentInfo: PackImage['info'] = JSON.parse(infoKey);
      const blob = await loadPackMediaDisplay(mx, mxcUrl, {
        info: currentInfo,
        size,
        animate,
        authentication,
        persist,
        allowNetwork,
        manual: manual || requestAnimation,
        isCancelled: () => cancelled,
      });
      if (cancelled) return;
      setResolved(blob ? { key, src: URL.createObjectURL(blob) } : undefined);
      setError(!blob && allowNetwork);
    };
    run().catch(() => {
      if (!cancelled) setError(true);
    });
    return () => {
      cancelled = true;
    };
  }, [
    mxcUrl,
    mx,
    authentication,
    size,
    infoKey,
    key,
    animate,
    allowNetwork,
    manual,
    requestAnimation,
    visible,
    eager,
    persist,
    attempt,
  ]);
  useEffect(
    () => () => {
      if (resolved) URL.revokeObjectURL(resolved.src);
    },
    [resolved]
  );
  const load = useCallback(() => {
    setRequested(mxcUrl);
    setAttempt((value) => value + 1);
  }, [mxcUrl]);
  return {
    src: visible || eager ? selectCachedMediaSrc({ httpUrl: key, error, resolved }) : undefined,
    error,
    ref,
    load,
  };
};
