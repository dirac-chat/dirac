import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { isAppMediaUrl, receivedImage } from '../utils/media/receivedMedia';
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
import { AvatarCorsError, loadAvatarMedia } from '../utils/media/loadAvatarMedia';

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
  const [visible, setVisible] = useState(false);
  const [pixels, setPixels] = useState(0);
  const eager = options?.eager ?? false;
  const enabled = options?.enabled !== false;
  useEffect(() => {
    if (!element) return undefined;
    const measure = () =>
      setPixels(
        avatarSize(options?.size ?? element.getBoundingClientRect().width, window.devicePixelRatio)
      );
    measure();
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    resize?.observe(element);
    window.addEventListener('resize', measure);
    const unobserve = observeIntersection(null, element, setVisible);
    return () => {
      resize?.disconnect();
      unobserve();
      window.removeEventListener('resize', measure);
    };
  }, [element, options?.size]);
  const mxc = avatarMxc(mx, source);
  const direct =
    !mxc && source && /^(blob:|data:image\/|https?:\/|\/)/i.test(source) ? source : undefined;
  const localSource = direct && isAppMediaUrl(direct) ? direct : undefined;
  const size = eager ? avatarSize(options?.size ?? 64, window.devicePixelRatio) : pixels;
  const original = !!options?.original;
  const animated = original || !reduced;
  const key = JSON.stringify([
    source,
    size,
    authentication,
    animated,
    original,
    avatarClientScope(mx),
  ]);
  const [resolved, setResolved] = useState<{ key: string; src: string }>();
  const [failedKey, setFailedKey] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const active =
    enabled && (visible || eager) && (size > 0 || original) && avatarSessionActive(mx, generation);
  useEffect(() => {
    if (!active) {
      setResolved(undefined);
      return undefined;
    }
    const load = mxc
      ? loadAvatarMedia(mx, mxc, { size, animated, authentication, original, retry: attempt > 0 })
      : localSource &&
        fetch(localSource).then((response) => {
          if (!response.ok) throw new Error('Avatar request failed');
          return response.blob();
        });
    if (!load) {
      setResolved(undefined);
      return undefined;
    }
    let cancelled = false;
    let url: string | undefined;
    setFailedKey(undefined);
    load
      .then((blob) => receivedImage(blob))
      .then((blob) => {
        if (cancelled || !avatarSessionActive(mx, generation)) return;
        url = URL.createObjectURL(blob);
        setResolved({ key, src: url });
      })
      .catch((error: unknown) => {
        if (cancelled || !avatarSessionActive(mx, generation)) return;
        if (error instanceof AvatarCorsError && !authentication)
          setResolved({ key, src: error.url });
        else setFailedKey(key);
      });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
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
  let displaySrc: string | undefined;
  if (active && failedKey !== key) {
    if (!mxc && !localSource) displaySrc = direct;
    else if (resolved?.key === key) displaySrc = resolved.src;
  }
  return {
    ref,
    src: displaySrc,
    error: failedKey === key,
    onError: () => setFailedKey(key),
    retry: () => setAttempt((value) => value + 1),
  };
};
