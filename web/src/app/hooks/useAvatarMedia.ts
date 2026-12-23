import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useMediaClient } from './useMediaClient';
import { useReducedMotion } from './useCachedMediaSrc';
import { observeIntersection } from '../utils/media/packMediaVisibility';
import { avatarMxc, avatarSize, localAvatar } from '../utils/media/avatarSource';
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

// Shared singleton ResizeObserver and window resize listener for dynamically
// sized avatars so mounting hundreds of avatars does not allocate hundreds of
// observers or window event listeners.
const avatarResizeCallbacks = new Map<Element, () => void>();
let sharedAvatarResizeObserver: ResizeObserver | undefined;
let windowResizeInstalled = false;

const onAvatarWindowResize = () => {
  avatarResizeCallbacks.forEach((callback) => callback());
};

const observeAvatarResize = (element: Element, callback: () => void): (() => void) => {
  avatarResizeCallbacks.set(element, callback);
  if (typeof ResizeObserver !== 'undefined') {
    if (!sharedAvatarResizeObserver) {
      sharedAvatarResizeObserver = new ResizeObserver((entries) => {
        entries.forEach((entry) => {
          avatarResizeCallbacks.get(entry.target)?.();
        });
      });
    }
    sharedAvatarResizeObserver.observe(element);
  }
  if (!windowResizeInstalled && typeof window !== 'undefined') {
    windowResizeInstalled = true;
    window.addEventListener('resize', onAvatarWindowResize);
  }
  return () => {
    avatarResizeCallbacks.delete(element);
    sharedAvatarResizeObserver?.unobserve(element);
    if (avatarResizeCallbacks.size === 0) {
      sharedAvatarResizeObserver?.disconnect();
      sharedAvatarResizeObserver = undefined;
      if (windowResizeInstalled && typeof window !== 'undefined') {
        windowResizeInstalled = false;
        window.removeEventListener('resize', onAvatarWindowResize);
      }
    }
  };
};

// Existing resolved Matrix URLs are accepted at the component boundary. The
// actual fetch is rebuilt from MXC and measured CSS size, not the caller's URL size.
export const useAvatarMedia = (
  source?: string,
  options?: {
    size?: number;
    eager?: boolean;
    original?: boolean;
    enabled?: boolean;
    /** Whose picture it is: the one shown stays until a new one of theirs is here. */
    owner?: string;
  }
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
  const explicitSize = options?.size;
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio : 1;
  const fixedSize = explicitSize !== undefined ? avatarSize(explicitSize, dpr) : undefined;
  useLayoutEffect(() => {
    if (fixedSize !== undefined || !element) return undefined;
    const measure = () =>
      setPixels(avatarSize(element.getBoundingClientRect().width, window.devicePixelRatio));
    measure();
    return observeAvatarResize(element, measure);
  }, [element, fixedSize]);
  useEffect(() => {
    if (!element) return undefined;
    return observeIntersection(null, element, setVisible);
  }, [element]);
  const mxc = avatarMxc(mx, source);
  const localSource = mxc ? undefined : localAvatar(source);
  const size = fixedSize ?? (eager ? avatarSize(64, dpr) : pixels);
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
  const inUse = (visible !== false || eager) && failedKey !== key;
  const owner =
    options?.owner === undefined
      ? undefined
      : JSON.stringify([options.owner, avatarClientScope(mx), generation]);
  const last = useRef<{ owner?: string; key: string; image: NonNullable<typeof image> }>(undefined);
  const before =
    cacheable &&
    !image &&
    owner !== undefined &&
    last.current?.owner === owner &&
    !last.current.image.revoked
      ? last.current
      : undefined;
  const shown = inUse ? image ?? before?.image : undefined;
  const shownKey = image ? key : before?.key ?? key;
  useLayoutEffect(() => {
    if (!shown) return undefined;
    last.current = { owner, key: shownKey, image: shown };
    return retainAvatarImage(shownKey, shown);
  }, [owner, shownKey, shown]);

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
  return {
    ref,
    src: shown?.image.src,
    error: failedKey === key,
    onError: () => setFailedKey(key),
    retry: () => setAttempt((value) => value + 1),
  };
};
