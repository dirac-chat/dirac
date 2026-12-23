import React, { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { TimelineItem } from '../../../backend/protocol.gen';
import { AttachmentViewerOverlay } from '../../components/attachment-viewer';
import {
  ImageViewer,
  ImageViewerGalleryItem,
  ImageViewerMetadata,
  ImageViewerResolvedImage,
} from '../../components/image-viewer';
import { oneAtATime } from '../../components/image-viewer/galleryThumbnails';
import { useMediaClient } from '../../hooks/useMediaClient';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import { usePrefetchMakesThumbnails } from '../../hooks/usePrefetchMakesThumbnails';
import { downloadDecryptedMedia, downloadMedia, mxcUrlToHttp } from '../../utils/matrix';
import { buildMediaCacheKey, loadCachedMedia, MediaPool } from '../../utils/media-cache';
import { isHeicMimeType, maybeDecodeHeicForDisplay } from '../../utils/media/codecs/heicCodec';
import { FALLBACK_MIMETYPE } from '../../utils/mimeTypes';
import { mediaShownFor, readWithin } from '../../utils/media/mediaClient';
import { isAppMediaUrl, receivedImage } from '../../utils/media/receivedMedia';
import { mediaStableId } from '../../utils/downloadName';
import { StartDownloadParams } from '../../hooks/useMediaDownload';
import { hiddenMediaKey, hiddenUserMediaKey, revealedMediaKey } from '../../state/hiddenMedia';
import {
  useHiddenMediaAtom,
  useRoomMediaAutoLoad,
  useSetMediaHidden,
} from '../../state/hooks/hiddenMedia';
import { resolveMediaVisibility } from '../../state/mediaVisibility';
import {
  TimelineImage,
  downloadOf,
  galleryHolds,
  galleryThumbnailSize,
  timelineImages,
} from './timelineImages';
import {
  ViewerState,
  ViewerTarget,
  beginShowing,
  failShowing,
  finishShowing,
} from './timelineImageViewerState';

const metadataOf = (image: TimelineImage): ImageViewerMetadata => ({
  sourceUrl: image.url,
  filename: image.filename,
  downloadId: mediaStableId(image.encInfo, image.url),
  mimeType: image.mimeType,
  sizeBytes: image.size,
  width: image.width,
  height: image.height,
  eventId: image.eventId,
  sentAt: image.sentAt,
  encrypted: !!image.encInfo,
  hasThumbnail: !!(image.thumbnailUrl || image.thumbnailEncInfo),
  thumbnailUrl: image.thumbnailEncInfo?.url ?? image.thumbnailUrl,
  thumbnailMimeType: image.thumbnailMimeType,
  thumbnailWidth: image.thumbnailWidth,
  thumbnailHeight: image.thumbnailHeight,
  thumbnailSizeBytes: image.thumbnailSize,
  thumbnailEncrypted: !!image.thumbnailEncInfo,
});

const safeAlt = (alt: string): string => {
  const trimmed = alt.trim();
  return trimmed.length > 0 ? trimmed : 'Image';
};

const LOADING_INDICATOR_DELAY_MS = 150;

/**
 * The most of a file read for a tile of the gallery strip: a file without a
 * thumbnail of its own is read for its tile only up to this, and a larger one
 * gets no picture there (it still opens, and saves, from the viewer). As much
 * as the thumbnail cache keeps of one file.
 */
export const PREVIEW_LIMIT = 8 * 1024 * 1024;

// Blurred in the viewer as on the timeline: the same rules.
const visibilityOf = (image: TimelineImage, hidden: Set<string>) =>
  resolveMediaVisibility({
    markedAsSpoiler: image.markedAsSpoiler,
    senderFiltered: hidden.has(hiddenUserMediaKey(image.senderId)),
    localHidden: hidden.has(hiddenMediaKey(image.url)),
    revealed: hidden.has(revealedMediaKey(image.url)),
  });

type OverlayProps = {
  roomId: string;
  state: ViewerState;
  images: TimelineImage[];
  canNavigatePrev: boolean;
  canNavigateNext: boolean;
  onNavigatePrev: () => void;
  onNavigateNext: () => void;
  onClose: () => void;
  onSelect: (eventId: string) => void;
  /** Tries again to load a picture that failed to. */
  onRetry: () => void;
  /** What Download saves: the picture that was sent. */
  original?: StartDownloadParams;
  resolveThumbnail: (
    image: TimelineImage,
    signal?: AbortSignal
  ) => Promise<ImageViewerResolvedImage | null>;
};

/**
 * The open viewer. It reads the hidden-media set itself, so that a change
 * to it shows at once in the viewer without the timeline drawing again.
 */
function TimelineImageViewerOverlay({
  roomId,
  state,
  images,
  canNavigatePrev,
  canNavigateNext,
  onNavigatePrev,
  onNavigateNext,
  onClose,
  onSelect,
  onRetry,
  original,
  resolveThumbnail,
}: OverlayProps) {
  const hidden = useAtomValue(useHiddenMediaAtom());
  const setMediaHidden = useSetMediaHidden();
  const autoLoad = useRoomMediaAutoLoad(roomId);
  // Where pictures wait to be asked for, the strip has those that were looked
  // at here, and the names of the others.
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const shownId = state.src ? state.eventId : undefined;
  useEffect(() => {
    if (shownId) setSeen((ids) => (ids.has(shownId) ? ids : new Set(ids).add(shownId)));
  }, [shownId]);

  const galleryItems = useMemo<ImageViewerGalleryItem[]>(
    () =>
      images.map((image) => ({
        id: image.eventId,
        alt: image.alt,
        spoiler: visibilityOf(image, hidden).blurred,
        resolveThumbnail:
          autoLoad || seen.has(image.eventId)
            ? (signal) => resolveThumbnail(image, signal)
            : undefined,
      })),
    [images, hidden, resolveThumbnail, autoLoad, seen]
  );

  // A reveal in the viewer is recorded as a click on the blurred picture
  // would record it, so the timeline shows it revealed once the viewer closes.
  const handleGalleryReveal = useCallback(
    (eventId: string) => {
      const image = images.find((entry) => entry.eventId === eventId);
      if (!image) return;
      const { reason } = visibilityOf(image, hidden);
      if (reason === 'hidden') {
        setMediaHidden({ type: 'SHOW', key: hiddenMediaKey(image.url) });
      } else if (reason !== undefined) {
        setMediaHidden({ type: 'HIDE', key: revealedMediaKey(image.url) });
      }
    },
    [images, hidden, setMediaHidden]
  );

  return (
    <AttachmentViewerOverlay open requestClose={onClose}>
      <ImageViewer
        src={state.src}
        alt={state.alt}
        requestClose={onClose}
        metadata={state.metadata}
        canNavigatePrev={canNavigatePrev}
        canNavigateNext={canNavigateNext}
        onNavigatePrev={onNavigatePrev}
        onNavigateNext={onNavigateNext}
        navigationBusy={state.navigating}
        imageLoading={state.showLoadingIndicator}
        loadFailed={state.failed}
        onRetry={onRetry}
        galleryItems={galleryItems}
        galleryCurrentId={state.eventId}
        onGalleryItemSelect={onSelect}
        onGalleryItemReveal={handleGalleryReveal}
        original={original}
      />
    </AttachmentViewerOverlay>
  );
}

export type TimelineImageViewer = {
  /** Opens the viewer on a picture of the timeline. */
  open: (eventId: string, alt: string) => void;
  /** The viewer, while it is open. */
  viewer: ReactNode;
};

/**
 * One image viewer for the whole timeline: it steps from a picture to the
 * previous and next pictures of the loaded timeline, and its gallery strip
 * shows all of them.
 */
export const useTimelineImageViewer = (
  items: ReadonlyArray<TimelineItem>,
  roomId: string
): TimelineImageViewer => {
  const mx = useMediaClient();
  const useAuthentication = useMediaAuthentication();
  const thumbnailsMadeHere = usePrefetchMakesThumbnails();
  const ignoredUserList = useIgnoredUsers();
  const ignoredUsers = useMemo(() => new Set(ignoredUserList), [ignoredUserList]);
  const ignoredUsersRef = useRef<ReadonlySet<string>>(ignoredUsers);
  ignoredUsersRef.current = ignoredUsers;

  const [state, setState] = useState<ViewerState | null>(null);
  const stateRef = useRef<ViewerState | null>(null);
  stateRef.current = state;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  // Each new picture to show bumps the sequence; a load that finishes after
  // another one started is dropped.
  const sequenceRef = useRef(0);
  const loadingTimeoutRef = useRef<number | undefined>(undefined);

  const clearLoadingTimeout = () => {
    if (loadingTimeoutRef.current !== undefined) {
      window.clearTimeout(loadingTimeoutRef.current);
      loadingTimeoutRef.current = undefined;
    }
  };

  const resolveImage = useCallback(
    async (
      pool: MediaPool,
      matrixUrl: string,
      encInfo: EncryptedAttachmentInfo | undefined,
      mimeType: string | undefined,
      thumbnail: boolean,
      eventId: string,
      explicitThumbnail = false
    ): Promise<ImageViewerResolvedImage> => {
      // Named as the timeline names it, so that both share what is loaded.
      const size = thumbnail
        ? galleryThumbnailSize(explicitThumbnail, !!encInfo, thumbnailsMadeHere === true)
        : undefined;
      const address = size
        ? mxcUrlToHttp(mx, matrixUrl, useAuthentication, size.width, size.height, size.resizeMethod)
        : mxcUrlToHttp(mx, matrixUrl, useAuthentication);
      const mediaUrl = address && mediaShownFor(address, { roomId, eventId });
      if (!mediaUrl) throw new Error('Invalid media URL');
      const maxBytes = thumbnail ? PREVIEW_LIMIT : undefined;

      if (encInfo) {
        const cacheKey = buildMediaCacheKey({ url: mediaUrl, mimeType, encInfo });
        const cached = await loadCachedMedia(pool, cacheKey, async () => {
          const fileContent = await downloadDecryptedMedia(
            mediaUrl,
            mimeType ?? FALLBACK_MIMETYPE,
            encInfo,
            mx.getAccessToken(),
            maxBytes
          );
          return maybeDecodeHeicForDisplay(fileContent);
        });
        // Only a passive raster is published: an SVG or other document type
        // opened from the image menu would run in the app's origin.
        const display = await receivedImage(cached);
        return { src: URL.createObjectURL(display), ownedSrc: true };
      }
      if (useAuthentication || isAppMediaUrl(mediaUrl)) {
        const cacheKey = buildMediaCacheKey({ url: mediaUrl, mimeType });
        const cached = await loadCachedMedia(pool, cacheKey, async () => {
          const fileContent = await downloadMedia(
            mediaUrl,
            mx.getAccessToken(),
            undefined,
            maxBytes
          );
          return maybeDecodeHeicForDisplay(fileContent);
        });
        // Only a passive raster is published: an SVG or other document type
        // opened from the image menu would run in the app's origin.
        const display = await receivedImage(cached);
        return { src: URL.createObjectURL(display), ownedSrc: true };
      }
      if (isHeicMimeType(mimeType)) {
        const cacheKey = buildMediaCacheKey({ url: mediaUrl, mimeType });
        const display = await loadCachedMedia(pool, cacheKey, async () => {
          const response = await fetch(mediaUrl);
          if (!response.ok) throw new Error(`Media download failed: ${response.status}`);
          const blob =
            maxBytes === undefined ? await response.blob() : await readWithin(response, maxBytes);
          return receivedImage(await maybeDecodeHeicForDisplay(blob));
        });
        return { src: URL.createObjectURL(display), ownedSrc: true };
      }
      return { src: mediaUrl, ownedSrc: false };
    },
    [mx, useAuthentication, roomId, thumbnailsMadeHere]
  );

  // Encrypted originals are large: the strip loads them one at a time, and
  // not at all for a tile scrolled away before its turn.
  const [loadOriginal] = useState(oneAtATime);

  // The gallery strip's small picture: the event's own thumbnail when it has
  // one, else a thumbnail of the original (or the original, when encrypted).
  const resolveThumbnail = useCallback(
    async (
      image: TimelineImage,
      signal?: AbortSignal
    ): Promise<ImageViewerResolvedImage | null> => {
      const candidates: Array<{
        url: string;
        encInfo?: EncryptedAttachmentInfo;
        mimeType?: string;
        explicitThumbnail: boolean;
      }> = [];
      const seen = new Set<string>();
      const add = (
        url: string | undefined,
        encInfo: EncryptedAttachmentInfo | undefined,
        mimeType: string | undefined,
        explicitThumbnail: boolean
      ) => {
        if (!url) return;
        const key = `${url}|${encInfo ? 'enc' : 'plain'}|${mimeType ?? ''}`;
        if (seen.has(key)) return;
        seen.add(key);
        candidates.push({ url, encInfo, mimeType, explicitThumbnail });
      };
      add(image.thumbnailEncInfo?.url, image.thumbnailEncInfo, image.thumbnailMimeType, true);
      add(image.thumbnailUrl, undefined, image.thumbnailMimeType, true);
      add(image.url, image.encInfo, image.mimeType, false);

      return candidates.reduce<Promise<ImageViewerResolvedImage | null>>(
        async (previous, candidate) => {
          const found = await previous;
          if (found || signal?.aborted) return found;
          const load = () =>
            resolveImage(
              'thumbnail',
              candidate.url,
              candidate.encInfo,
              candidate.mimeType,
              true,
              image.eventId,
              candidate.explicitThumbnail
            );
          const original = candidate.url === image.url && !!candidate.encInfo;
          try {
            return await (original ? loadOriginal(load, signal) : load());
          } catch {
            return null;
          }
        },
        Promise.resolve(null)
      );
    },
    [resolveImage, loadOriginal]
  );

  // Shows a picture once it has loaded, with a spinner if that takes a
  // moment. The picture on screen stays until then, and stays if the next
  // one fails to load (see `beginShowing`).
  const show = useCallback(
    async (image: TimelineImage | undefined, eventId: string, alt: string) => {
      sequenceRef.current += 1;
      const sequence = sequenceRef.current;
      clearLoadingTimeout();
      const target: ViewerTarget = {
        eventId,
        alt: image?.alt ?? safeAlt(alt),
        inGallery: !!image,
        metadata: image ? metadataOf(image) : undefined,
      };
      if (!image) {
        // Not a picture of the gallery: its details alone.
        setState((current) => {
          if (current?.ownedSrc && current.src) URL.revokeObjectURL(current.src);
          return beginShowing(null, target);
        });
        return;
      }
      setState((current) => beginShowing(current, target));

      loadingTimeoutRef.current = window.setTimeout(() => {
        if (sequenceRef.current !== sequence) return;
        setState((s) => (s ? { ...s, showLoadingIndicator: true } : s));
      }, LOADING_INDICATOR_DELAY_MS);

      try {
        const resolved = await resolveImage(
          'full',
          image.url,
          image.encInfo,
          image.mimeType,
          false,
          image.eventId
        );
        // A picture removed while it loaded is not shown: the viewer closes.
        if (
          sequenceRef.current !== sequence ||
          !galleryHolds(itemsRef.current, ignoredUsersRef.current, image.eventId)
        ) {
          if (resolved.ownedSrc) URL.revokeObjectURL(resolved.src);
          return;
        }
        clearLoadingTimeout();
        setState((s) => {
          if (!s) {
            if (resolved.ownedSrc) URL.revokeObjectURL(resolved.src);
            return s;
          }
          if (s.ownedSrc && s.src) URL.revokeObjectURL(s.src);
          return finishShowing(target, resolved);
        });
      } catch {
        if (sequenceRef.current !== sequence) return;
        clearLoadingTimeout();
        setState((s) => (s ? failShowing(s) : s));
      }
    },
    [resolveImage]
  );

  const open = useCallback(
    (eventId: string, alt: string) => {
      const image = timelineImages(itemsRef.current, ignoredUsersRef.current).find(
        (entry) => entry.eventId === eventId
      );
      show(image, eventId, alt);
    },
    [show]
  );

  const viewerOpen = state !== null;
  // The pictures of the loaded timeline, while the viewer is open: new ones
  // join the strip as they arrive, removed ones leave it.
  const images = useMemo(
    () => (viewerOpen ? timelineImages(items, ignoredUsers) : []),
    [viewerOpen, items, ignoredUsers]
  );
  const position = state ? images.findIndex((image) => image.eventId === state.eventId) : -1;
  // The picture shown left the gallery: it was removed, or its sender is
  // now ignored. It is not shown again, and the viewer closes.
  const gone = !!state?.inGallery && position < 0;
  const previous = position > 0 ? images[position - 1] : undefined;
  const next = position >= 0 && position < images.length - 1 ? images[position + 1] : undefined;

  const handlePrev = useCallback(() => {
    if (!previous || stateRef.current?.navigating) return;
    show(previous, previous.eventId, previous.alt);
  }, [previous, show]);
  const handleNext = useCallback(() => {
    if (!next || stateRef.current?.navigating) return;
    show(next, next.eventId, next.alt);
  }, [next, show]);

  const handleClose = useCallback(() => {
    sequenceRef.current += 1;
    clearLoadingTimeout();
    setState((current) => {
      if (current?.ownedSrc && current.src) URL.revokeObjectURL(current.src);
      return null;
    });
  }, []);

  const handleRetry = useCallback(() => {
    const { current } = stateRef;
    if (!current || current.navigating) return;
    const image = images.find((entry) => entry.eventId === current.eventId);
    if (image) show(image, image.eventId, image.alt);
  }, [images, show]);

  const handleGallerySelect = useCallback(
    (eventId: string) => {
      if (stateRef.current?.eventId === eventId) return;
      const image = images.find((entry) => entry.eventId === eventId);
      if (image) show(image, image.eventId, image.alt);
    },
    [images, show]
  );

  useEffect(
    () => () => {
      sequenceRef.current += 1;
      if (loadingTimeoutRef.current !== undefined) window.clearTimeout(loadingTimeoutRef.current);
      const { current } = stateRef;
      if (current?.ownedSrc && current.src) URL.revokeObjectURL(current.src);
    },
    []
  );

  useEffect(() => {
    if (gone) handleClose();
  }, [gone, handleClose]);

  const shownImage = state && images.find((image) => image.eventId === state.eventId);
  const original = useMemo(() => {
    const address = shownImage && mxcUrlToHttp(mx, shownImage.url, useAuthentication);
    const src =
      shownImage && address && mediaShownFor(address, { roomId, eventId: shownImage.eventId });
    return shownImage && src ? downloadOf(shownImage, src) : undefined;
  }, [shownImage, mx, useAuthentication, roomId]);

  const viewer =
    state && !gone ? (
      <TimelineImageViewerOverlay
        roomId={roomId}
        state={state}
        images={images}
        canNavigatePrev={!!previous}
        canNavigateNext={!!next}
        onNavigatePrev={handlePrev}
        onNavigateNext={handleNext}
        onClose={handleClose}
        onSelect={handleGallerySelect}
        onRetry={handleRetry}
        original={original}
        resolveThumbnail={resolveThumbnail}
      />
    ) : null;

  return { open, viewer };
};
