import React, { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { TimelineItem } from '../../../backend/protocol.gen';
import {
  IEncryptedFile,
  IImageContent,
  MATRIX_SPOILER_PROPERTY_NAME,
} from '../../../types/matrix/common';
import { AttachmentViewerOverlay } from '../../components/attachment-viewer';
import {
  ImageViewer,
  ImageViewerGalleryItem,
  ImageViewerMetadata,
  ImageViewerResolvedImage,
} from '../../components/image-viewer';
import { useMediaClient } from '../../hooks/useMediaClient';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { downloadDecryptedMedia, downloadMedia, mxcUrlToHttp } from '../../utils/matrix';
import { buildMediaCacheKey, loadCachedMedia, MediaPool } from '../../utils/media-cache';
import {
  decodeHeicToDisplayBlob,
  isHeicMimeType,
  maybeDecodeHeicForDisplay,
} from '../../utils/media/codecs/heicCodec';
import { FALLBACK_MIMETYPE } from '../../utils/mimeTypes';
import { mediaStableId } from '../../utils/downloadName';
import { hiddenMediaKey, hiddenUserMediaKey, revealedMediaKey } from '../../state/hiddenMedia';
import { useHiddenMediaSnapshot, useSetMediaHidden } from '../../state/hooks/hiddenMedia';
import { resolveMediaVisibility } from '../../state/mediaVisibility';

/** A picture of the timeline, as the viewer shows it. */
export type TimelineImage = {
  eventId: string;
  alt: string;
  filename?: string;
  url: string;
  size?: number;
  width?: number;
  height?: number;
  sentAt: number;
  mimeType?: string;
  encInfo?: IEncryptedFile;
  thumbnailUrl?: string;
  thumbnailWidth?: number;
  thumbnailHeight?: number;
  thumbnailMimeType?: string;
  thumbnailSize?: number;
  thumbnailEncInfo?: IEncryptedFile;
  markedAsSpoiler: boolean;
  senderId: string;
};

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The picture an item shows: an image message or a sticker, sent and not removed. */
export const timelineImageOf = (entry: TimelineItem): TimelineImage | undefined => {
  if (entry.kind !== 'event' || !entry.eventId) return undefined;
  const { body } = entry;
  let content: IImageContent;
  if (body.t === 'sticker') {
    content = asObject(body.content) as IImageContent;
  } else if (body.t === 'message' && body.eventType === 'm.room.message') {
    content = asObject(body.content) as IImageContent;
    if (content.msgtype !== 'm.image') return undefined;
  } else {
    return undefined;
  }

  const mediaUrl = content.file?.url ?? content.url;
  if (typeof mediaUrl !== 'string') return undefined;
  const info = asObject(content.info) as NonNullable<IImageContent['info']>;
  const thumbnailInfo = info.thumbnail_info;

  return {
    eventId: entry.eventId,
    alt:
      typeof content.body === 'string' && content.body.trim().length > 0 ? content.body : 'Image',
    filename: typeof content.filename === 'string' ? content.filename : undefined,
    url: mediaUrl,
    size: info.size,
    width: info.w,
    height: info.h,
    sentAt: entry.ts,
    mimeType: info.mimetype,
    encInfo: content.file,
    thumbnailUrl: typeof info.thumbnail_url === 'string' ? info.thumbnail_url : undefined,
    thumbnailWidth: thumbnailInfo?.w,
    thumbnailHeight: thumbnailInfo?.h,
    thumbnailMimeType: thumbnailInfo?.mimetype,
    thumbnailSize: thumbnailInfo?.size,
    thumbnailEncInfo: info.thumbnail_file,
    markedAsSpoiler: content[MATRIX_SPOILER_PROPERTY_NAME] === true,
    senderId: entry.sender,
  };
};

/** The pictures among the items, oldest first. */
export const timelineImages = (items: ReadonlyArray<TimelineItem>): TimelineImage[] => {
  const images: TimelineImage[] = [];
  items.forEach((entry) => {
    const image = timelineImageOf(entry);
    if (image) images.push(image);
  });
  return images;
};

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

type ViewerState = {
  eventId: string;
  alt: string;
  src?: string;
  ownedSrc: boolean;
  navigating: boolean;
  showLoadingIndicator: boolean;
  metadata?: ImageViewerMetadata;
};

const LOADING_INDICATOR_DELAY_MS = 150;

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
export const useTimelineImageViewer = (items: ReadonlyArray<TimelineItem>): TimelineImageViewer => {
  const mx = useMediaClient();
  const useAuthentication = useMediaAuthentication();
  const getHiddenMediaSnapshot = useHiddenMediaSnapshot();
  const setMediaHidden = useSetMediaHidden();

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
      thumbnail: boolean
    ): Promise<ImageViewerResolvedImage> => {
      const mediaUrl =
        thumbnail && !encInfo
          ? mxcUrlToHttp(mx, matrixUrl, useAuthentication, 192, 192, 'scale')
          : mxcUrlToHttp(mx, matrixUrl, useAuthentication);
      if (!mediaUrl) throw new Error('Invalid media URL');

      if (encInfo) {
        const cacheKey = buildMediaCacheKey({ url: mediaUrl, mimeType, encInfo });
        const display = await loadCachedMedia(pool, cacheKey, async () => {
          const fileContent = await downloadDecryptedMedia(
            mediaUrl,
            mimeType ?? FALLBACK_MIMETYPE,
            encInfo,
            mx.getAccessToken()
          );
          return maybeDecodeHeicForDisplay(fileContent, mimeType);
        });
        return { src: URL.createObjectURL(display), ownedSrc: true };
      }
      if (useAuthentication) {
        const cacheKey = buildMediaCacheKey({ url: mediaUrl, mimeType });
        const display = await loadCachedMedia(pool, cacheKey, async () => {
          const fileContent = await downloadMedia(mediaUrl, mx.getAccessToken());
          return maybeDecodeHeicForDisplay(fileContent, mimeType);
        });
        return { src: URL.createObjectURL(display), ownedSrc: true };
      }
      if (isHeicMimeType(mimeType)) {
        const cacheKey = buildMediaCacheKey({ url: mediaUrl, mimeType });
        const display = await loadCachedMedia(pool, cacheKey, async () => {
          const response = await fetch(mediaUrl);
          return decodeHeicToDisplayBlob(await response.blob());
        });
        return { src: URL.createObjectURL(display), ownedSrc: true };
      }
      return { src: mediaUrl, ownedSrc: false };
    },
    [mx, useAuthentication]
  );

  // The gallery strip's small picture: the event's own thumbnail when it has
  // one, else a thumbnail of the original (or the original, when encrypted).
  const resolveThumbnail = useCallback(
    async (image: TimelineImage): Promise<ImageViewerResolvedImage | null> => {
      const candidates: Array<{
        url: string;
        encInfo?: EncryptedAttachmentInfo;
        mimeType?: string;
      }> = [];
      const seen = new Set<string>();
      const add = (
        url: string | undefined,
        encInfo?: EncryptedAttachmentInfo,
        mimeType?: string
      ) => {
        if (!url) return;
        const key = `${url}|${encInfo ? 'enc' : 'plain'}|${mimeType ?? ''}`;
        if (seen.has(key)) return;
        seen.add(key);
        candidates.push({ url, encInfo, mimeType });
      };
      add(image.thumbnailEncInfo?.url, image.thumbnailEncInfo, image.thumbnailMimeType);
      add(image.thumbnailUrl, undefined, image.thumbnailMimeType);
      add(image.url, image.encInfo, image.mimeType);

      return candidates.reduce<Promise<ImageViewerResolvedImage | null>>(
        async (previous, candidate) => {
          const found = await previous;
          if (found) return found;
          try {
            return await resolveImage(
              'thumbnail',
              candidate.url,
              candidate.encInfo,
              candidate.mimeType,
              true
            );
          } catch {
            return null;
          }
        },
        Promise.resolve(null)
      );
    },
    [resolveImage]
  );

  // Shows a picture: its name and details at once, the picture itself once
  // it has loaded, and a spinner if that takes a moment.
  const show = useCallback(
    async (image: TimelineImage | undefined, eventId: string, alt: string) => {
      sequenceRef.current += 1;
      const sequence = sequenceRef.current;
      clearLoadingTimeout();
      setState((current) => {
        if (current?.ownedSrc && current.src) URL.revokeObjectURL(current.src);
        return {
          eventId,
          alt: image?.alt ?? safeAlt(alt),
          src: undefined,
          ownedSrc: false,
          navigating: true,
          showLoadingIndicator: false,
          metadata: image ? metadataOf(image) : undefined,
        };
      });
      if (!image) return;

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
          false
        );
        if (sequenceRef.current !== sequence) {
          if (resolved.ownedSrc) URL.revokeObjectURL(resolved.src);
          return;
        }
        clearLoadingTimeout();
        setState((s) => {
          if (!s) {
            if (resolved.ownedSrc) URL.revokeObjectURL(resolved.src);
            return s;
          }
          return {
            ...s,
            src: resolved.src,
            ownedSrc: resolved.ownedSrc,
            navigating: false,
            showLoadingIndicator: false,
          };
        });
      } catch {
        if (sequenceRef.current !== sequence) return;
        clearLoadingTimeout();
        setState((s) => (s ? { ...s, navigating: false, showLoadingIndicator: false } : s));
      }
    },
    [resolveImage]
  );

  const open = useCallback(
    (eventId: string, alt: string) => {
      const image = timelineImages(itemsRef.current).find((entry) => entry.eventId === eventId);
      show(image, eventId, alt);
    },
    [show]
  );

  const viewerOpen = state !== null;
  // The pictures of the loaded timeline, while the viewer is open: new ones
  // join the strip as they arrive, removed ones leave it.
  const images = useMemo(() => (viewerOpen ? timelineImages(items) : []), [viewerOpen, items]);
  const position = state ? images.findIndex((image) => image.eventId === state.eventId) : -1;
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

  // Blurred in the strip as on the timeline: the same rules, against the
  // hidden-media set as it was when the strip was built.
  const visibilityOf = useCallback(
    (image: TimelineImage, hidden: Set<string>) =>
      resolveMediaVisibility({
        markedAsSpoiler: image.markedAsSpoiler,
        senderFiltered: hidden.has(hiddenUserMediaKey(image.senderId)),
        localHidden: hidden.has(hiddenMediaKey(image.url)),
        revealed: hidden.has(revealedMediaKey(image.url)),
      }),
    []
  );

  const galleryItems = useMemo<ImageViewerGalleryItem[]>(() => {
    if (images.length === 0) return [];
    const hidden = getHiddenMediaSnapshot();
    return images.map((image) => ({
      id: image.eventId,
      alt: image.alt,
      spoiler: visibilityOf(image, hidden).blurred,
      resolveThumbnail: () => resolveThumbnail(image),
    }));
  }, [images, getHiddenMediaSnapshot, visibilityOf, resolveThumbnail]);

  const handleGallerySelect = useCallback(
    (eventId: string) => {
      if (stateRef.current?.eventId === eventId) return;
      const image = images.find((entry) => entry.eventId === eventId);
      if (image) show(image, image.eventId, image.alt);
    },
    [images, show]
  );

  // A reveal in the viewer is recorded as a click on the blurred picture
  // would record it, so the timeline shows it revealed once the viewer closes.
  const handleGalleryReveal = useCallback(
    (eventId: string) => {
      const image = images.find((entry) => entry.eventId === eventId);
      if (!image) return;
      const { reason } = visibilityOf(image, getHiddenMediaSnapshot());
      if (reason === 'hidden') {
        setMediaHidden({ type: 'SHOW', key: hiddenMediaKey(image.url) });
      } else if (reason !== undefined) {
        setMediaHidden({ type: 'HIDE', key: revealedMediaKey(image.url) });
      }
    },
    [images, visibilityOf, getHiddenMediaSnapshot, setMediaHidden]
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

  const viewer = state ? (
    <AttachmentViewerOverlay open requestClose={handleClose}>
      <ImageViewer
        src={state.src}
        alt={state.alt}
        requestClose={handleClose}
        metadata={state.metadata}
        canNavigatePrev={!!previous}
        canNavigateNext={!!next}
        onNavigatePrev={handlePrev}
        onNavigateNext={handleNext}
        navigationBusy={state.navigating}
        imageLoading={state.showLoadingIndicator}
        galleryItems={galleryItems}
        galleryCurrentId={state.eventId}
        onGalleryItemSelect={handleGallerySelect}
        onGalleryItemReveal={handleGalleryReveal}
      />
    </AttachmentViewerOverlay>
  ) : null;

  return { open, viewer };
};
