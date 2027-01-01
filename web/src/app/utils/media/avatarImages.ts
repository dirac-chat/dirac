import { onListedSignIns, onSignInsChanged } from '../../state/signIns';
import { sweepAvatarMedia } from '../avatar-media-store';
import {
  avatarClientScope,
  avatarDiskSignIn,
  avatarGeneration,
  avatarSessionActive,
  subscribeAvatarSession,
} from './avatarSession';
import { nativeMediaBase, type MediaClient } from './mediaClient';
import { receivedImage } from './receivedMedia';

export type AvatarImage = {
  image: HTMLImageElement;
  bytes: number;
  users: number;
  revoked?: boolean;
  client: MediaClient;
};

// Keep recently shown pictures ready across view remounts. The idle budget
// includes decoded pixels, and pictures on screen cannot be evicted.
const WEB_IDLE_BYTES = 16 * 1024 * 1024;
const NATIVE_DESKTOP_IDLE_BYTES = 6 * 1024 * 1024;
const NATIVE_ANDROID_IDLE_BYTES = 3 * 1024 * 1024;
const idleBytesLimit = (): number => {
  if (!nativeMediaBase()) return WEB_IDLE_BYTES;
  return /Android/i.test(globalThis.navigator?.userAgent ?? '')
    ? NATIVE_ANDROID_IDLE_BYTES
    : NATIVE_DESKTOP_IDLE_BYTES;
};
const DECODE_WAIT_MS = 10_000;
const images = new Map<string, AvatarImage>();
const loading = new Map<string, { client: MediaClient; promise: Promise<void> }>();
const listeners = new Map<string, Set<() => void>>();

export const getAvatarImage = (key: string) => images.get(key);

// Keys are `useAvatarMedia`'s: a JSON array whose first two members are the
// picture's mxc and its thumbnail size, and whose last names the sign-in the
// picture was loaded for (`avatarClientScope`).
const keyPrefix = (mxc: string) => `${JSON.stringify([mxc]).slice(0, -1)},`;
const keyParts = (key: string): { size: number; scope: unknown } => {
  try {
    const parts = JSON.parse(key) as unknown[];
    const size = parts[1];
    return {
      size: typeof size === 'number' ? size : Infinity,
      scope: parts[parts.length - 1],
    };
  } catch {
    return { size: Infinity, scope: undefined };
  }
};

/**
 * The smallest decoded thumbnail of the picture `mxc` the page holds for
 * the sign-in of `client`, if any; else the load of one already under way
 * for it, to wait for. A picture another signed-in account loaded is not
 * this one's to read: its homeserver may not serve it to this account.
 */
export const findAvatarImage = (
  mxc: string,
  client: MediaClient
): { image: HTMLImageElement } | { loading: Promise<void> } | undefined => {
  const prefix = keyPrefix(mxc);
  const scope = avatarClientScope(client);
  let found: HTMLImageElement | undefined;
  let foundSize = Infinity;
  images.forEach((entry, key) => {
    if (!key.startsWith(prefix) || entry.revoked) return;
    const parts = keyParts(key);
    if (parts.scope !== scope) return;
    if (!found || parts.size < foundSize) {
      found = entry.image;
      foundSize = parts.size;
    }
  });
  if (found) return { image: found };
  let pending: Promise<void> | undefined;
  loading.forEach(({ promise }, key) => {
    if (!pending && key.startsWith(prefix) && keyParts(key).scope === scope) pending = promise;
  });
  return pending ? { loading: pending } : undefined;
};

export const subscribeAvatarImage = (key: string, listener: () => void) => {
  const set = listeners.get(key) ?? new Set();
  listeners.set(key, set);
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size) listeners.delete(key);
  };
};

const notify = (key: string) => listeners.get(key)?.forEach((listener) => listener());

const revokeWhenUnused = (key: string, entry: AvatarImage) => {
  // React's layout cleanup can run before its DOM mutations finish.
  queueMicrotask(() => {
    if (entry.users || entry.revoked || images.get(key) === entry) return;
    // eslint-disable-next-line no-param-reassign
    entry.revoked = true;
    const { src } = entry.image;
    entry.image.removeAttribute?.('src');
    URL.revokeObjectURL(src);
  });
};

const forget = (key: string, entry: AvatarImage) => {
  images.delete(key);
  notify(key);
  revokeWhenUnused(key, entry);
};

let trimTimer: ReturnType<typeof setTimeout> | undefined;
const scheduleTrim = () => {
  if (trimTimer !== undefined) return;
  trimTimer = setTimeout(() => {
    trimTimer = undefined;
    const idle = [...images].filter(([, entry]) => !entry.users);
    let bytes = idle.reduce((total, [, entry]) => total + entry.bytes, 0);
    const idleLimit = idleBytesLimit();
    idle.forEach(([key, entry]) => {
      if (bytes <= idleLimit) return;
      forget(key, entry);
      bytes -= entry.bytes;
    });
  }, 0);
};

export const retainAvatarImage = (key: string, entry: AvatarImage) => {
  // eslint-disable-next-line no-param-reassign
  entry.users += 1;
  if (images.get(key) === entry) {
    images.delete(key);
    images.set(key, entry);
  }
  return () => {
    // eslint-disable-next-line no-param-reassign
    entry.users -= 1;
    revokeWhenUnused(key, entry);
    scheduleTrim();
  };
};

export const prepareAvatarImage = (
  key: string,
  client: MediaClient,
  load: () => Promise<Blob>
): Promise<void> => {
  if (images.has(key)) return Promise.resolve();
  const existing = loading.get(key);
  if (existing) return existing.promise;
  const generation = avatarGeneration();
  const promise = Promise.resolve()
    .then(load)
    .then((blob) => receivedImage(blob))
    .then(async (blob) => {
      const current = () =>
        loading.get(key)?.promise === promise && avatarSessionActive(client, generation);
      if (!current()) return;
      const image = new Image();
      const src = URL.createObjectURL(blob);
      image.src = src;
      let published = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Everybody who wants this picture waits for this one load.
        await Promise.race([
          image.decode(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Avatar decode timed out')), DECODE_WAIT_MS);
          }),
        ]);
        if (!current()) return;
        const bytes = blob.size + image.naturalWidth * image.naturalHeight * 4;
        images.set(key, { client, image, bytes, users: 0 });
        published = true;
        notify(key);
        scheduleTrim();
      } finally {
        clearTimeout(timer);
        if (!published) {
          image.removeAttribute?.('src');
          URL.revokeObjectURL(src);
        }
      }
    })
    .finally(() => {
      if (loading.get(key)?.promise === promise) loading.delete(key);
    });
  loading.set(key, { client, promise });
  return promise;
};

const clear = (matches: (client: MediaClient) => boolean) => {
  loading.forEach(({ client }, key) => {
    if (matches(client)) loading.delete(key);
  });
  images.forEach((entry, key) => {
    if (matches(entry.client)) forget(key, entry);
  });
};

subscribeAvatarSession(() => clear(() => true));
onSignInsChanged(({ ended }) => {
  if (!ended.length) return;
  clear((client) =>
    ended.some(
      ({ account, slot, signIn }) =>
        client.getUserId() === account &&
        client.owner?.slot === slot &&
        (client.owner.signIn === undefined || client.owner.signIn === signIn)
    )
  );
});

// Pictures saved on the device for a sign-in the account list no longer
// holds go, also those of one that ended while no page was open to see it
// end (a removal cut off before the page cleared them).
onListedSignIns((listed) => {
  sweepAvatarMedia((key) => listed.has(avatarDiskSignIn(key))).catch(() => undefined);
});
