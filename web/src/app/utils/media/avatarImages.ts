import { onSignInsChanged } from '../../state/signIns';
import { avatarGeneration, avatarSessionActive, subscribeAvatarSession } from './avatarSession';
import type { MediaClient } from './mediaClient';
import { receivedImage } from './receivedMedia';

type AvatarImage = {
  image: HTMLImageElement;
  bytes: number;
  users: number;
  revoked?: boolean;
  client: MediaClient;
};

// Keep recently shown pictures ready across view remounts. The idle budget
// includes decoded pixels, and pictures on screen cannot be evicted.
const IDLE_BYTES = 16 * 1024 * 1024;
const images = new Map<string, AvatarImage>();
const loading = new Map<string, { client: MediaClient; promise: Promise<void> }>();
const listeners = new Map<string, Set<() => void>>();

export const getAvatarImage = (key: string) => images.get(key);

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
    URL.revokeObjectURL(entry.image.src);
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
    idle.forEach(([key, entry]) => {
      if (bytes <= IDLE_BYTES) return;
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
      try {
        await image.decode();
        if (!current()) return;
        const bytes = blob.size + image.naturalWidth * image.naturalHeight * 4;
        images.set(key, { client, image, bytes, users: 0 });
        published = true;
        notify(key);
        scheduleTrim();
      } finally {
        if (!published) URL.revokeObjectURL(src);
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
