import { useCallback, useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { isAppMediaUrl } from '../utils/media/receivedMedia';
import { useMediaClient } from './useMediaClient';
import { useReducedMotion } from './useCachedMediaSrc';
import { observeIntersection } from '../utils/media/packMediaVisibility';
import { avatarMxc, avatarSize } from '../utils/media/avatarSource';
import {
  avatarClientScope,
  avatarGeneration,
  avatarSessionActive,
  subscribeAvatarSession,
} from '../utils/media/avatarSession';
import { loadAvatarMedia } from '../utils/media/loadAvatarMedia';
import {
  getAvatarImage,
  prepareAvatarImage,
  retainAvatarImage,
  subscribeAvatarImage,
} from '../utils/media/avatarImages';

// Existing resolved Matrix URLs are accepted at the component boundary. The
// actual fetch is rebuilt from MXC and measured CSS size, not the caller's URL size.
export const useAvatarMedia = (
  source?: string,
  options?: { size?: number; eager?: boolean; original?: boolean; enabled?: boolean }
) => {
  const mx = useMediaClient();
  // Every homeserver this app works with serves media to logged-in users only.
  const authentication = true;
  const reduced = useReducedMotion();
  const generation = useSyncExternalStore(subscribeAvatarSession, avatarGeneration);
  const [element, setElement] = useState<Element | null>(null);
  const ref = useCallback((node: Element | null) => setElement(node), []);
  const [visible, setVisible] = useState<boolean>();
  const [pixels, setPixels] = useState(0);
  const eager = options?.eager ?? false;
  const enabled = options?.enabled !== false;
  useLayoutEffect(() => {
    if (!element) return undefined;
    const measure = () =>
      setPixels(
        avatarSize(options?.size ?? element.getBoundingClientRect().width, window.devicePixelRatio)
      );
    measure();
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    resize?.observe(element);
    window.addEventListener('resize', measure);
    return () => {
      resize?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [element, options?.size]);
  useEffect(() => {
    if (!element) return undefined;
    return observeIntersection(null, element, setVisible);
  }, [element]);
  const mxc = avatarMxc(mx, source);
  const direct =
    !mxc && source && /^(blob:|data:image\/|https?:\/|\/)/i.test(source) ? source : undefined;
  const localSource = direct && isAppMediaUrl(direct) ? direct : undefined;
  const size = eager ? avatarSize(options?.size ?? 64, window.devicePixelRatio) : pixels;
  const original = !!options?.original;
  const animated = original || !reduced;
  const key = JSON.stringify([
    mxc ?? source,
    size,
    authentication,
    animated,
    original,
    avatarClientScope(mx),
  ]);
  const [failedKey, setFailedKey] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const usable = enabled && (size > 0 || original) && avatarSessionActive(mx, generation);
  const cacheable = usable && !!(mxc || localSource);
  const subscribe = useCallback(
    (listener: () => void) => (cacheable ? subscribeAvatarImage(key, listener) : () => undefined),
    [cacheable, key]
  );
  const snapshot = useCallback(
    () => (cacheable ? getAvatarImage(key) : undefined),
    [cacheable, key]
  );
  const image = useSyncExternalStore(subscribe, snapshot);
  // A remount can use a decoded cache hit before the intersection observer's
  // first callback. Still wait for that callback before starting new loads.
  const shown = (visible !== false || eager) && failedKey !== key ? image : undefined;
  useLayoutEffect(() => (shown ? retainAvatarImage(key, shown) : undefined), [key, shown]);

  const active = usable && (visible || eager);
  useEffect(() => {
    if (!active) return undefined;
    const load = mxc
      ? () =>
          loadAvatarMedia(mx, mxc, { size, animated, authentication, original, retry: attempt > 0 })
      : localSource &&
        (() =>
          fetch(localSource).then((response) => {
            if (!response.ok) throw new Error('Avatar request failed');
            return response.blob();
          }));
    if (!load) return undefined;
    let cancelled = false;
    setFailedKey(undefined);
    prepareAvatarImage(key, mx, load).catch(() => {
      if (!cancelled && avatarSessionActive(mx, generation)) setFailedKey(key);
    });
    return () => {
      cancelled = true;
    };
  }, [
    active,
    mx,
    mxc,
    localSource,
    key,
    size,
    animated,
    authentication,
    original,
    generation,
    attempt,
  ]);
  // Retry when connectivity/session setup recovers. Shared failure TTL still
  // suppresses repeated unsupported-thumbnail requests from other instances.
  useEffect(() => {
    const retry = () => setAttempt((value) => value + 1);
    window.addEventListener('online', retry);
    navigator.serviceWorker?.addEventListener('controllerchange', retry);
    if (failedKey === key) {
      const timer = setTimeout(retry, 30_100);
      return () => {
        clearTimeout(timer);
        window.removeEventListener('online', retry);
        navigator.serviceWorker?.removeEventListener('controllerchange', retry);
      };
    }
    return () => {
      window.removeEventListener('online', retry);
      navigator.serviceWorker?.removeEventListener('controllerchange', retry);
    };
  }, [failedKey, key]);
  const directSrc = active && failedKey !== key && !cacheable ? direct : undefined;
  return {
    ref,
    src: shown?.image.src ?? directSrc,
    error: failedKey === key,
    onError: () => setFailedKey(key),
    retry: () => setAttempt((value) => value + 1),
  };
};
