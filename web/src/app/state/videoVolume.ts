import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from './utils/atomWithLocalStorage';

export type VideoVolume = {
  volume: number;
  muted: boolean;
};

const VIDEO_VOLUME = 'videoVolume';

export const DEFAULT_VIDEO_VOLUME: VideoVolume = {
  volume: 1,
  muted: false,
};

/**
 * Read a stored volume back into something safe to hand a media element.
 *
 * `HTMLMediaElement.volume` throws on anything outside 0..1, and this blob is
 * plain localStorage — an older build, a hand edit or a half-written value can
 * put anything in there — so every field is clamped or replaced.
 */
export const sanitizeVideoVolume = (stored: unknown): VideoVolume => {
  const value = stored as Partial<VideoVolume> | null | undefined;
  const volume =
    typeof value?.volume === 'number' && Number.isFinite(value.volume)
      ? Math.min(Math.max(value.volume, 0), 1)
      : DEFAULT_VIDEO_VOLUME.volume;
  const muted = typeof value?.muted === 'boolean' ? value.muted : DEFAULT_VIDEO_VOLUME.muted;
  return { volume, muted };
};

/**
 * The preference a `volumechange` on a timeline video should leave behind.
 *
 * `autoPlayForcedMute` is true while the element is muted only because the
 * timeline started it without a user gesture — browsers refuse to autoplay with
 * sound. That mute is ours rather than a choice, so it must never overwrite a
 * remembered unmuted state; everything the user does to the native controls
 * does. Returns the current value unchanged when nothing moved, so the caller
 * can skip the write.
 */
export const nextVideoVolume = (
  current: VideoVolume,
  element: VideoVolume,
  autoPlayForcedMute: boolean
): VideoVolume => {
  const { volume } = sanitizeVideoVolume(element);
  const muted = autoPlayForcedMute && element.muted ? current.muted : element.muted;
  if (volume === current.volume && muted === current.muted) return current;
  return { volume, muted };
};

/**
 * Last volume/mute the user picked on a timeline video. Per-device
 * (localStorage) and shared by every account on it, like the rest of the
 * playback preferences.
 */
export const videoVolumeAtom = atomWithLocalStorage<VideoVolume>(
  VIDEO_VOLUME,
  (key) => sanitizeVideoVolume(getLocalStorageItem<unknown>(key, undefined)),
  (key, value) => setLocalStorageItem(key, value)
);
