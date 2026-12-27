import type { PrefetchLinkPreviews } from '../../backend/protocol.gen';
import type { EncUrlPreviewAnswer } from './encUrlPreview';
import { HIDDEN_ROOM_MEDIA_PREFIX, HIDDEN_USER_MEDIA_PREFIX } from './hiddenMedia';
import { messageMediaLoads } from './pictureLoading';
import type { MediaAutoLoadMode } from './settings';

export type PrefetchLinkPreviewsInput = {
  urlPreview: boolean;
  mediaAutoLoad: MediaAutoLoadMode;
  metered: boolean;
  encUrlPreview: EncUrlPreviewAnswer;
  hiddenMedia: Iterable<string>;
};

/**
 * Turns the UI's link-preview and media auto-load settings for one account into
 * the policy the media pre-fetch obeys. Anything that waits for a click in the
 * UI (previews off, encrypted previews undecided or off, media auto-load off,
 * per-room media auto-load off, or a filtered sender) is excluded so the
 * backend never asks a homeserver about those links ahead of time.
 */
export const prefetchLinkPreviewsOf = ({
  urlPreview,
  mediaAutoLoad,
  metered,
  encUrlPreview,
  hiddenMedia,
}: PrefetchLinkPreviewsInput): PrefetchLinkPreviews => {
  const autoLoad = messageMediaLoads(mediaAutoLoad, metered);
  const plain = autoLoad && urlPreview;
  const encrypted = autoLoad && encUrlPreview.decided && encUrlPreview.show;
  if (!plain && !encrypted) {
    return {
      plain: false,
      encrypted: false,
      excludedRooms: [],
      excludedSenders: [],
    };
  }
  const rooms = new Set<string>();
  const senders = new Set<string>();
  for (const key of hiddenMedia) {
    if (key.startsWith(HIDDEN_ROOM_MEDIA_PREFIX)) {
      const roomId = key.slice(HIDDEN_ROOM_MEDIA_PREFIX.length);
      if (roomId) rooms.add(roomId);
    } else if (key.startsWith(HIDDEN_USER_MEDIA_PREFIX)) {
      const userId = key.slice(HIDDEN_USER_MEDIA_PREFIX.length);
      if (userId) senders.add(userId);
    }
  }
  return {
    plain,
    encrypted,
    excludedRooms: Array.from(rooms).sort(),
    excludedSenders: Array.from(senders).sort(),
  };
};
