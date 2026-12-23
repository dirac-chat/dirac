/* eslint-disable no-await-in-loop, max-classes-per-file */
import { fetchNative, type MediaClient } from './mediaClient';
import { abortWhenStill } from './mediaPatience';
import {
  buildMediaCacheKey,
  getCachedMedia,
  invalidateCachedMedia,
  loadCachedMedia,
} from '../media-cache';
import { readAvatarMedia, removeAvatarMedia, writeAvatarMedia } from '../avatar-media-store';
import {
  avatarClientScope,
  avatarDiskScope,
  avatarGeneration,
  avatarSessionActive,
} from './avatarSession';
import { BANNER_MAX, BANNER_SIZE, avatarSource } from './avatarSource';
import { validatePackMedia } from './validatePackMedia';
import { inspectPackMedia } from './inspectPackMedia';
import { Arrived, firstFrameOf, startOf } from './movingPicture';
import { rasterAvatarPreview, withNativeAvatar } from './nativeAvatar';

export class AvatarLoadError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}
export class AvatarCorsError extends Error {
  constructor(readonly url: string) {
    super('Legacy thumbnail requires direct image loading');
  }
}
const failures = new Map<string, { until: number; error: Error }>();
let failureGeneration = -1;
const validations = new WeakMap<Blob, Map<string, Promise<void>>>();
const validate = (blob: Blob, original: boolean, animated: boolean): Promise<void> => {
  let cached = validations.get(blob);
  if (!cached) {
    cached = new Map();
    validations.set(blob, cached);
  }
  const key = `${original}:${animated}`;
  if (cached.has(key)) return cached.get(key)!;
  const validation = (async () => {
    const info = inspectPackMedia(new Uint8Array(await blob.arrayBuffer()), blob.type);
    const pixels = (info.width ?? 0) * (info.height ?? 0);
    if (!pixels) {
      await withNativeAvatar(blob, original ? 24_000_000 : 4_000_000, async () => undefined);
      return;
    }
    if (
      pixels > (original ? 24_000_000 : 4_000_000) ||
      (info.animated && pixels * (info.frameCount ?? Infinity) > 64_000_000)
    )
      throw new AvatarLoadError('Avatar exceeds safe decoding limits');
    // One frame alone does not move, though its file may be made for more.
    if (!animated && info.animated && info.frameCount !== 1)
      throw new AvatarLoadError('Static avatar unavailable');
    await validatePackMedia(blob);
  })();
  cached.set(key, validation);
  return validation;
};

// Bound the actual transfer, including chunked responses without Content-Length.
// Of a preview that moves where a still one is wanted, or that is too large, the
// first frame is what comes: some homeservers send the file itself for a
// preview, whatever was asked for.
const fetchAvatar = async (
  url: string,
  token: string | null | undefined,
  original: boolean,
  animated: boolean
) => {
  const controller = new AbortController();
  const still = abortWhenStill(controller, url, 30_000);
  const maxBytes = (original ? 64 : 2) * 1024 * 1024;
  try {
    const response = await fetchNative(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: controller.signal,
    });
    if (!response.ok)
      throw new AvatarLoadError(`Avatar request failed (${response.status})`, response.status);
    const declaredTooLarge = Number(response.headers.get('content-length')) > maxBytes;
    if (declaredTooLarge && original) throw new AvatarLoadError('Avatar is too large');
    if (!response.body) throw new AvatarLoadError('Avatar response is empty');
    const reader = response.body.getReader();
    const arrived = new Arrived();
    try {
      // eslint-disable-next-line no-constant-condition, no-await-in-loop
      while (true) {
        // eslint-disable-next-line no-await-in-loop
        const result = await reader.read();
        if (result.done) break;
        still.moved();
        arrived.add(result.value);
        const tooLarge = declaredTooLarge || arrived.length > maxBytes;
        if (!original && (tooLarge || !animated)) {
          const { moves } = startOf(arrived.bytes);
          const frame = moves !== false ? firstFrameOf(arrived.bytes) : undefined;
          if (frame && frame.size <= maxBytes) return frame;
          if (declaredTooLarge && moves === false) throw new AvatarLoadError('Avatar is too large');
        }
        if (arrived.length > maxBytes) throw new AvatarLoadError('Avatar is too large');
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return new Blob([arrived.bytes], {
      type: response.headers.get('content-type')?.split(';')[0] ?? '',
    });
  } finally {
    still.end();
    controller.abort();
  }
};

export type AvatarOptions = {
  size: number;
  animated: boolean;
  authentication: boolean;
  original?: boolean;
  /** A profile's banner instead of its picture; `size` says nothing then. */
  banner?: boolean;
  retry?: boolean;
};
export const avatarKeys = (mx: MediaClient, mxc: string, options: AvatarOptions, local = false) => {
  const url = avatarSource(
    mx,
    mxc,
    options.size,
    options.animated,
    options.authentication,
    options.original,
    options.banner
  );
  const pictureSize = local ? 512 : options.size;
  const representationSize = options.banner ? BANNER_SIZE.width : pictureSize;
  const thumbnail = [local ? 'local-preview' : 'thumbnail', options.banner ? 'scale' : 'crop'];
  const disk = JSON.stringify([
    avatarDiskScope(mx),
    mxc,
    options.original ? 'original' : thumbnail[0],
    options.original ? null : representationSize,
    options.original ? null : thumbnail[1],
    options.animated,
    1,
  ]);
  return {
    url,
    disk,
    memory: buildMediaCacheKey({ url: local ? disk : url, scope: avatarClientScope(mx) }),
  };
};

export const peekAvatarMedia = (mx: MediaClient, mxc: string, options: AvatarOptions) =>
  getCachedMedia(options.original ? 'full' : 'avatar', avatarKeys(mx, mxc, options).memory) ??
  (!options.original
    ? getCachedMedia('avatar', avatarKeys(mx, mxc, options, true).memory)
    : undefined);

export const loadAvatarMedia = async (
  mx: MediaClient,
  mxc: string,
  options: AvatarOptions
): Promise<Blob> => {
  const generation = avatarGeneration();
  const active = () => avatarSessionActive(mx, generation);
  if (!active()) throw new AvatarLoadError('Avatar session ended');
  if (failureGeneration !== generation) {
    failures.clear();
    failureGeneration = generation;
  }
  // An animated request can fall back to the server's static representation.
  const modes = options.animated && !options.original ? [true, false] : [options.animated];
  let lastError: unknown;
  // eslint-disable-next-line no-restricted-syntax
  for (const animated of modes) {
    const current = { ...options, animated };
    const keys = avatarKeys(mx, mxc, current);
    try {
      if (options.retry) failures.delete(keys.memory);
      const failed = failures.get(keys.memory);
      if (failed && failed.until > Date.now()) throw failed.error;
      const blob = await loadCachedMedia(
        options.original ? 'full' : 'avatar',
        keys.memory,
        async () => {
          if (!active()) throw new AvatarLoadError('Avatar session ended');
          const disk = options.original ? {} : await readAvatarMedia(keys.disk);
          if (!active()) throw new AvatarLoadError('Avatar session ended');
          if (disk.blob) {
            try {
              await validate(disk.blob, false, animated);
              return disk.blob;
            } catch {
              await removeAvatarMedia(keys.disk);
            }
          }
          if (!options.original) {
            const localKeys = avatarKeys(mx, mxc, current, true);
            const local =
              getCachedMedia('avatar', localKeys.memory) ??
              (await readAvatarMedia(localKeys.disk)).blob;
            if (local) {
              try {
                await validate(local, false, animated);
                return local;
              } catch {
                invalidateCachedMedia(localKeys.memory);
                await removeAvatarMedia(localKeys.disk);
              }
            }
          }
          if (!active()) throw new AvatarLoadError('Avatar session ended');
          let downloaded: Blob;
          try {
            downloaded = await fetchAvatar(
              keys.url,
              options.authentication ? mx.getAccessToken() : undefined,
              !!options.original,
              animated
            );
          } catch (error) {
            // Cross-origin <img> is supported by older media servers that do not
            // permit CORS fetches. Never use this fallback for authenticated media.
            if (!options.authentication && error instanceof TypeError)
              throw new AvatarCorsError(keys.url);
            throw error;
          }
          const inspection = inspectPackMedia(
            new Uint8Array(await downloaded.arrayBuffer()),
            downloaded.type
          );
          if (!options.original && (!inspection.width || !inspection.height))
            downloaded = await rasterAvatarPreview(downloaded, options.size);
          await validate(downloaded, !!options.original, animated);
          if (!active()) throw new AvatarLoadError('Avatar session ended');
          if (!options.original) await writeAvatarMedia(keys.disk, downloaded, disk.epoch);
          if (!active()) throw new AvatarLoadError('Avatar session ended');
          return downloaded;
        }
      );
      if (!active()) throw new AvatarLoadError('Avatar session ended');
      try {
        await validate(blob, !!options.original, animated);
      } catch (error) {
        invalidateCachedMedia(keys.memory);
        if (!options.original) await removeAvatarMedia(keys.disk);
        throw error;
      }
      if (!active()) throw new AvatarLoadError('Avatar session ended');
      return blob;
    } catch (error) {
      lastError = error;
      if (!active()) throw error;
      failures.set(keys.memory, {
        until: Date.now() + 30_000,
        error: error instanceof Error ? error : new Error('Avatar unavailable'),
      });
      while (failures.size > 512) failures.delete(failures.keys().next().value!);
      if (error instanceof AvatarLoadError && (error.status === 401 || error.status === 403))
        throw error;
    }
  }
  throw lastError;
};

export const seedAvatarMedia = async (
  mx: MediaClient,
  mxc: string,
  blob: Blob,
  authentication: boolean,
  generation: number,
  banner = false
) => {
  if (!avatarSessionActive(mx, generation)) return;
  const options = { size: 512, animated: true, authentication, original: true };
  const keys = avatarKeys(mx, mxc, options);
  await loadCachedMedia('full', keys.memory, async () => blob);
  // Locally uploaded, bounded canonical images can also serve previews. They
  // have distinct keys: these bytes are not a server-produced crop thumbnail.
  if (blob.size > 2 * 1024 * 1024) return;
  try {
    const info = inspectPackMedia(new Uint8Array(await blob.arrayBuffer()), blob.type);
    if (
      !info.width ||
      !info.height ||
      Math.max(info.width, info.height) > (banner ? BANNER_MAX : 512)
    )
      return;
    await validate(blob, false, true);
    await Promise.all(
      [512].flatMap((size) =>
        (info.animated ? [true] : [true, false]).map(async (animated) => {
          const local = avatarKeys(mx, mxc, { size, animated, authentication, banner }, true);
          const disk = await readAvatarMedia(local.disk);
          if (!avatarSessionActive(mx, generation)) return;
          await loadCachedMedia('avatar', local.memory, async () => blob);
          if (avatarSessionActive(mx, generation))
            await writeAvatarMedia(local.disk, blob, disk.epoch);
        })
      )
    );
  } catch {
    /* Unsupported uploads remain available through the original viewer. */
  }
};
