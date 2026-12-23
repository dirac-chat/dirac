import React, { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Badge,
  Box,
  Button,
  Chip,
  Icon,
  IconButton,
  Icons,
  Spinner,
  Text,
  Tooltip,
  TooltipProvider,
  as,
} from 'folds';
import classNames from 'classnames';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { BlurhashCanvas } from './BlurhashCanvas';
import { useCachedMediaSrc, useReducedMotion } from '../../../hooks/useCachedMediaSrc';
import {
  IImageInfo,
  IThumbnailContent,
  MATRIX_BLUR_HASH_PROPERTY_NAME,
  MATRIX_IMAGE_ANIMATED_PROPERTY_NAME,
} from '../../../../types/matrix/common';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { NotAPictureError, isAppMediaUrl, receivedImage } from '../../../utils/media/receivedMedia';
import { useShownMediaUrls } from '../../../hooks/useMediaShownFor';
import { useMediaClient } from '../../../hooks/useMediaClient';
import * as css from './style.css';
import { bytesToSize } from '../../../utils/common';
import { onEnterOrSpace } from '../../../utils/keyboard';
import {
  FALLBACK_MIMETYPE,
  isAnimatedImageSource,
  isDefinitelyStaticImageMimeType,
} from '../../../utils/mimeTypes';
import {
  MediaTooLargeError,
  downloadDecryptedMedia,
  downloadMedia,
  mxcUrlToHttp,
} from '../../../utils/matrix';
import {
  buildMediaCacheKey,
  cacheMedia,
  getCachedMedia,
  invalidateCachedMedia,
  loadCachedMedia,
  MediaPool,
} from '../../../utils/media-cache';
import {
  imageDecodes,
  objectUrlAlive,
  useObjectUrl,
  useSwapWhenDecoded,
} from '../../../utils/media/objectUrls';
import { useStillPicture } from '../../../utils/media/firstFrame';
import {
  InlinePreviewBox,
  InlinePreviewShape,
  computeInlinePreviewDimensions,
  downscaleInlineImage,
  inlinePreviewSufficient,
  isOversizedInlineImage,
  resolveInlinePreviewBox,
} from '../../../utils/media/downscaleInlineImage';
import { pictureLoadStarted, queueReduction } from '../../../utils/media/pictureLoadOrder';
import { useMediaRetry } from '../../../hooks/useMediaRetry';
import { diagnostics, mediaFailureCause, mediaFailureLasting } from '../../../utils/diagnostics';
import { useMediaAuthentication } from '../../../hooks/useMediaAuthentication';
import { isHeicMimeType, maybeDecodeHeicForDisplay } from '../../../utils/media/codecs/heicCodec';
import { AttachmentViewerOverlay } from '../../attachment-viewer';
import { StartDownloadParams } from '../../../hooks/useMediaDownload';
import { mediaStableId } from '../../../utils/downloadName';
import { validBlurHash } from '../../../utils/blurHash';
import { hiddenMediaKey, revealedMediaKey } from '../../../state/hiddenMedia';
import { useMediaVisibility } from '../../../state/hooks/hiddenMedia';
import { mediaHideActionTooltip } from '../../../state/mediaVisibility';
import { usePrefetchMakesThumbnails, useSettled } from '../../../hooks/usePrefetchMakesThumbnails';
import { usePictureTurn } from '../../../hooks/useNearViewport';
import { asksForMadeThumbnail } from '../../../utils/media/madeThumbnail';

type RenderViewerProps = {
  src: string;
  alt: string;
  requestClose: () => void;
  // The attachment itself, which the viewer saves rather than what it shows
  // (a thumbnail, or a JPEG made from a HEIC picture).
  original?: StartDownloadParams;
};
type RenderImageProps = {
  style?: React.CSSProperties;
  alt: string;
  title: string;
  src: string;
  loading?: 'eager' | 'lazy';
  decoding?: 'async' | 'sync' | 'auto';
  onLoad: () => void;
  onError: () => void;
  onClick: () => void;
  onKeyDown?: React.KeyboardEventHandler;
  role?: 'button';
  'aria-label'?: string;
  tabIndex: number;
};
export type ImageThumbnailPreference = {
  width: number;
  height: number;
  resizeMethod?: string;
};

/** The reduced copy still to be made of a large picture shown as it is. */
// eslint-disable-next-line no-use-before-define
type InlineReduction = { make: () => Promise<ImageContentResolvedSrc | undefined> };

/**
 * What a picture resolved to: the bytes to show (the view makes and holds
 * their object URL), or a plain address an image loads itself.
 */
type ImageContentResolvedSrc = {
  blob?: Blob;
  src?: string;
  bytes?: number;
  /** Where the bytes are kept in the media cache, to drop them if they do not show. */
  cacheKey?: string;
  /** Full-resolution media cache key when `blob` is a downscaled inline preview. */
  originalCacheKey?: string;
  downscaled?: boolean;
  /** A reduced picture's size and the tile it was made for, when known. */
  preview?: InlinePreviewShape;
  /**
   * The reduced copy still to be made of what this shows (see
   * `pictureLoadOrder`): it replaces it once made and decoded.
   */
  reduction?: InlineReduction;
};

type ImageContentSource = {
  kind: 'thumbnail' | 'full';
  url: string;
  mimeType?: string;
  encInfo?: EncryptedAttachmentInfo;
  width?: number;
  height?: number;
  resizeMethod?: string;
};

export type ImageContentProps = {
  packMedia?: boolean;
  body: string;
  filename?: string;
  mimeType?: string;
  url: string;
  info?: IImageInfo & IThumbnailContent;
  encInfo?: EncryptedAttachmentInfo;
  autoPlay?: boolean;
  markedAsSpoiler?: boolean;
  spoilerReason?: string;
  senderId?: string;
  onImageViewerOpen?: (src: string, alt: string) => void;
  onImageViewerRequest?: (alt: string) => void;
  /** The file turned out to be no picture: the caller offers it as a file. */
  onNotAPicture?: () => void;
  thumbnailPreference?: ImageThumbnailPreference;
  renderViewer: (props: RenderViewerProps) => ReactNode;
  renderImage: (props: RenderImageProps) => ReactNode;
  showDeveloperTools?: boolean;
};

const ANIMATED_IMAGE_INLINE_SIZE_LIMIT = 8 * 1024 * 1024;
const ANIMATED_IMAGE_INLINE_PIXEL_LIMIT = 20_000_000;

type DecodedPicture = {
  blob: Blob;
  dimensions?: { width: number; height: number };
};

// The picture each cached Blob was shown as, once it decoded: a tile mounted
// again (scrolled back to, or remounted by the list) whose bytes are still in
// the memory cache shows them in its first paint, by the same object URL as
// before while that lives, instead of a placeholder until they are read again.
const decodedPictures = new WeakMap<Blob, DecodedPicture>();

// The downscaled inline preview produced from a cached full-resolution Blob, so
// remounting the tile paints the reduced preview on its first frame too, and a
// tile of another size reuses it when it is large enough there.
type InlinePreview = { blob: Blob; cacheKey: string; width: number; height: number };
const inlinePreviews = new WeakMap<Blob, InlinePreview>();

// What each reduced picture is: its size, the original's, and the tile it
// was made for. A tile that grows past what its picture can fill (a wider
// window, a denser screen) has it made again; see `useTilePreviewBox`.
const previewShapes = new WeakMap<Blob, InlinePreviewShape>();

// A tile's size settles for this long (a window being dragged larger) before
// its reduced picture is judged against it.
const TILE_RESIZE_SETTLE_MS = 300;

/**
 * The tile `element` fills, in device pixels, while `enabled`: measured once
 * laid out and again when its size or the screen's pixel ratio changes (the
 * window moved to another screen, or zoomed), once each change settles.
 */
const useTilePreviewBox = (
  element: HTMLElement | null,
  enabled: boolean
): InlinePreviewBox | undefined => {
  const [box, setBox] = useState<InlinePreviewBox>();
  useEffect(() => {
    if (!element || !enabled) return undefined;
    let timer: number | undefined;
    const measure = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const width = element.clientWidth;
        const height = element.clientHeight;
        // Not laid out (in a part not displayed): nothing to judge by.
        if (width <= 0 || height <= 0) return;
        const next = resolveInlinePreviewBox(width, height);
        setBox((current) =>
          current && current.width === next.width && current.height === next.height ? current : next
        );
      }, TILE_RESIZE_SETTLE_MS);
    };
    // A query matches only the ratio it was made for: on a change it is made
    // again for the new one.
    const ratio: { query?: MediaQueryList; onChange: () => void } = { onChange: () => undefined };
    const watchRatio = () => {
      ratio.query?.removeEventListener('change', ratio.onChange);
      ratio.query =
        typeof window.matchMedia === 'function'
          ? window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
          : undefined;
      ratio.query?.addEventListener('change', ratio.onChange);
    };
    ratio.onChange = () => {
      watchRatio();
      measure();
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined;
    observer?.observe(element);
    watchRatio();
    measure();
    return () => {
      window.clearTimeout(timer);
      observer?.disconnect();
      ratio.query?.removeEventListener('change', ratio.onChange);
    };
  }, [element, enabled]);
  return enabled ? box : undefined;
};

// Originals (by media cache key) whose reduced picture failed to show: they
// are shown as they are from then on, from the bytes already held.
const refusedPreviews = new Set<string>();

const previewFits = (
  preview: InlinePreview,
  dimensions: { width: number; height: number },
  box: InlinePreviewBox
): boolean => {
  const needed = computeInlinePreviewDimensions(dimensions.width, dimensions.height, box);
  return !!needed && preview.width >= needed.width && preview.height >= needed.height;
};

/** The picture `cached` shows as; bytes that are no picture are dropped, and fetched again. */
const decodedPicture = async (cached: Blob, cacheKey: string): Promise<DecodedPicture> => {
  const known = decodedPictures.get(cached);
  if (known) return known;
  const display = await receivedImage(cached);
  const dimensions = await imageDecodes(display).catch((undecodable) => {
    invalidateCachedMedia(cacheKey);
    throw undecodable;
  });
  const result: DecodedPicture = { blob: display, dimensions };
  decodedPictures.set(cached, result);
  return result;
};

export const ImageContent = as<'div', ImageContentProps>(
  (
    {
      className,
      body,
      filename,
      mimeType,
      packMedia = false,
      url,
      info,
      encInfo,
      autoPlay,
      markedAsSpoiler,
      spoilerReason,
      senderId,
      onImageViewerOpen,
      onImageViewerRequest,
      onNotAPicture,
      thumbnailPreference,
      renderViewer,
      renderImage,
      showDeveloperTools,
      ...props
    },
    ref
  ) => {
    const mx = useMediaClient();
    const shownUrls = useShownMediaUrls(mx);
    const useAuthentication = useMediaAuthentication();
    const [hovered, setHovered] = useState(false);
    const [pointedAt, setPointedAt] = useState(false);
    const cachedPack = packMedia && !encInfo;
    const [packReady, setPackReady] = useState<string>();
    const packDisplay = useCachedMediaSrc(cachedPack ? url : undefined, {
      info,
      size: 160,
      previewAnimation: hovered,
      autoLoad: autoPlay,
    });
    const packRef = packDisplay.ref;
    const loadPackDisplay = packDisplay.load;
    const [rootElement, setRootElement] = useState<HTMLDivElement | null>(null);
    const rootElementRef = useRef<HTMLDivElement | null>(null);
    // On screen it loads at once; near the screen, once those on screen have.
    const { load: nearViewport, onScreen } = usePictureTurn(cachedPack ? null : rootElement);
    const onScreenRef = useRef(onScreen);
    onScreenRef.current = onScreen;
    const elementRef = useCallback(
      (node: HTMLDivElement | null) => {
        rootElementRef.current = node;
        setRootElement(node);
        packRef(node);
        if (typeof ref === 'function') ref(node);
        else if (ref) {
          const forwarded = ref as React.MutableRefObject<HTMLDivElement | null>;
          forwarded.current = node;
        }
      },
      [ref, packRef]
    );
    const blurHash = validBlurHash(info?.[MATRIX_BLUR_HASH_PROPERTY_NAME]);
    const originalImageIsAnimated = useMemo(
      () =>
        info?.is_animated ??
        (!!info?.[MATRIX_IMAGE_ANIMATED_PROPERTY_NAME] || isAnimatedImageSource(body, mimeType)),
      [body, info, mimeType]
    );
    const reducedMotion = useReducedMotion();
    const originalImageIsSmallEnoughToAnimate = useMemo(() => {
      // Someone who asked for less motion sees it still, and moving in the viewer.
      if (!originalImageIsAnimated || reducedMotion) return false;
      if (typeof info?.size !== 'number' || info.size > ANIMATED_IMAGE_INLINE_SIZE_LIMIT)
        return false;
      if (typeof info.w !== 'number' || typeof info.h !== 'number') return true;
      return info.w * info.h <= ANIMATED_IMAGE_INLINE_PIXEL_LIMIT;
    }, [info?.h, info?.size, info?.w, originalImageIsAnimated, reducedMotion]);
    // A thumbnail the homeserver could not make (Synapse makes none of a HEIC
    // picture, for one) gives way to the picture itself.
    const [generatedThumbnailFailed, setGeneratedThumbnailFailed] = useState(false);
    // So does a thumbnail sent with it that is no picture itself.
    const [refusedThumbnail, setRefusedThumbnail] = useState<string>();
    // A host with the media pre-fetch switched on makes thumbnails of
    // encrypted pictures sent without one, which no homeserver can. Settled
    // once known, so the picture is asked for in one form only.
    const thumbnailsMadeHere = useSettled(usePrefetchMakesThumbnails());
    const awaitingForm =
      thumbnailsMadeHere === undefined &&
      !!encInfo &&
      typeof (info?.thumbnail_file?.url ?? info?.thumbnail_url) !== 'string';
    const preferredSource = useMemo<ImageContentSource>(() => {
      const thumbnailUrl = info?.thumbnail_file?.url ?? info?.thumbnail_url;
      const hasExplicitThumbnail =
        typeof thumbnailUrl === 'string' && thumbnailUrl !== refusedThumbnail;
      const explicitThumbnailIsDefinitelyStatic = isDefinitelyStaticImageMimeType(
        info?.thumbnail_info?.mimetype
      );
      const shouldUseOriginalInsteadOfExplicitThumbnail =
        hasExplicitThumbnail &&
        explicitThumbnailIsDefinitelyStatic &&
        originalImageIsAnimated &&
        originalImageIsSmallEnoughToAnimate;
      const shouldUseOriginalInsteadOfGeneratedThumbnail =
        !hasExplicitThumbnail && originalImageIsAnimated && originalImageIsSmallEnoughToAnimate;

      if (thumbnailPreference) {
        if (hasExplicitThumbnail) {
          if (!shouldUseOriginalInsteadOfExplicitThumbnail) {
            return {
              kind: 'thumbnail',
              url: thumbnailUrl,
              mimeType: info?.thumbnail_info?.mimetype ?? mimeType,
              encInfo: info?.thumbnail_file,
            };
          }
        } else if (
          !encInfo &&
          !shouldUseOriginalInsteadOfGeneratedThumbnail &&
          !generatedThumbnailFailed
        ) {
          return {
            kind: 'thumbnail',
            url,
            mimeType,
            width: thumbnailPreference.width,
            height: thumbnailPreference.height,
            resizeMethod: thumbnailPreference.resizeMethod,
          };
        } else if (
          asksForMadeThumbnail({
            encrypted: !!encInfo,
            madeHere: thumbnailsMadeHere === true,
            showOriginal: shouldUseOriginalInsteadOfGeneratedThumbnail,
            failed: generatedThumbnailFailed,
          })
        ) {
          return {
            kind: 'thumbnail',
            url,
            mimeType,
            encInfo,
            width: thumbnailPreference.width,
            height: thumbnailPreference.height,
            resizeMethod: thumbnailPreference.resizeMethod,
          };
        }
      }
      return {
        kind: 'full',
        url,
        mimeType,
        encInfo,
      };
    }, [
      encInfo,
      info,
      mimeType,
      originalImageIsAnimated,
      originalImageIsSmallEnoughToAnimate,
      thumbnailPreference,
      url,
      generatedThumbnailFailed,
      refusedThumbnail,
      thumbnailsMadeHere,
    ]);
    const generatedThumbnail =
      preferredSource.kind === 'thumbnail' && preferredSource.width !== undefined;
    const encInfoKey = useMemo(
      () => (preferredSource.encInfo ? JSON.stringify(preferredSource.encInfo) : ''),
      [preferredSource.encInfo]
    );
    const requestKey = `${preferredSource.kind}|${preferredSource.url}|${
      preferredSource.mimeType ?? FALLBACK_MIMETYPE
    }|${preferredSource.width ?? ''}|${preferredSource.height ?? ''}|${
      preferredSource.resizeMethod ?? ''
    }|${useAuthentication ? 'auth' : 'anon'}|${encInfoKey}`;

    const [load, setLoad] = useState(false);
    const [error, setError] = useState(false);
    const [viewer, setViewer] = useState(false);
    // Poster spoiler, the viewer's per-user filter, or a manual per-image
    // hide — resolved (and persisted) in one place so the timeline, the
    // compacted group, the other views and the image viewer all agree. See
    // state/mediaVisibility.ts for the rules.
    const visibility = useMediaVisibility({
      hideKey: hiddenMediaKey(url),
      revealKey: revealedMediaKey(url),
      senderId,
      markedAsSpoiler,
      spoilerReason,
    });
    const { blurred } = visibility;
    const [autoLoadedKey, setAutoLoadedKey] = useState<string>();
    const [pendingKey, setPendingKey] = useState<string>();
    const [resolved, setResolved] = useState<ImageContentResolvedSrc & { key: string }>();
    // The address an image could not show: the image is not drawn with it,
    // so that no broken picture shows while it is fetched again.
    const [broken, setBroken] = useState<string>();

    // Which in-memory pool (see ../../../utils/media-cache) this render's
    // bytes belong to: a thumbnail_file/generated-thumbnail source is small
    // and reused often (the gallery strip re-shows the same tile), so it
    // gets the 'thumbnail' pool; a full/original source — the eventual
    // viewer main image, or a tile with no usable thumbnail — gets 'full'.
    // Kept as its own pool so a burst of one kind can never evict the other.
    const mediaPool: MediaPool = preferredSource.kind === 'thumbnail' ? 'thumbnail' : 'full';

    const mediaUrl = useMemo(
      () =>
        mxcUrlToHttp(
          shownUrls,
          preferredSource.url,
          useAuthentication,
          preferredSource.width,
          preferredSource.height,
          preferredSource.resizeMethod
        ),
      [shownUrls, preferredSource, useAuthentication]
    );
    // Where the memory cache keeps this picture's bytes, for the sources it
    // keeps them for.
    const memoryCacheKey = useMemo(() => {
      if (!mediaUrl) return undefined;
      if (encInfoKey) {
        return buildMediaCacheKey({
          url: mediaUrl,
          mimeType: preferredSource.mimeType,
          encInfo: JSON.parse(encInfoKey) as EncryptedAttachmentInfo,
        });
      }
      if (useAuthentication || isAppMediaUrl(mediaUrl)) {
        return buildMediaCacheKey({ url: mediaUrl, mimeType: preferredSource.mimeType });
      }
      return undefined;
    }, [mediaUrl, encInfoKey, preferredSource.mimeType, useAuthentication]);

    const resolveSrc = useCallback(async (): Promise<ImageContentResolvedSrc> => {
      if (!mediaUrl) throw new Error('Invalid media URL');
      const parsedEncInfo = encInfoKey
        ? (JSON.parse(encInfoKey) as EncryptedAttachmentInfo)
        : undefined;
      const canDownscaleInline = preferredSource.kind === 'full' && !originalImageIsAnimated;
      // The tile's width and height both count: it shows the picture whole
      // or filling it (hovered, or by the user's choice), and the reduced
      // picture must be sharp either way.
      const previewBox = canDownscaleInline
        ? resolveInlinePreviewBox(
            rootElementRef.current?.clientWidth,
            rootElementRef.current?.clientHeight
          )
        : undefined;
      const previewScope = previewBox
        ? `inline-preview:${previewBox.width}x${previewBox.height}`
        : undefined;
      const cachedInlinePreview = (
        previewCacheKey: string | undefined,
        originalCacheKey: string
      ): ImageContentResolvedSrc | undefined => {
        if (!previewCacheKey || refusedPreviews.has(originalCacheKey)) return undefined;
        const cachedPreview = getCachedMedia('thumbnail', previewCacheKey);
        if (!cachedPreview) return undefined;
        return {
          blob: cachedPreview,
          bytes: cachedPreview.size,
          cacheKey: previewCacheKey,
          originalCacheKey,
          downscaled: true,
          preview: previewShapes.get(cachedPreview),
        };
      };

      const maybeDownscaleForInline = async (
        cached: Blob,
        display: Blob,
        originalCacheKey: string,
        previewCacheKey: string | undefined,
        dimensions?: { width: number; height: number }
      ): Promise<ImageContentResolvedSrc> => {
        const shownAsIs = { blob: display, bytes: display.size, cacheKey: originalCacheKey };
        if (
          !canDownscaleInline ||
          !previewCacheKey ||
          !previewBox ||
          refusedPreviews.has(originalCacheKey)
        ) {
          return shownAsIs;
        }
        if (dimensions && !isOversizedInlineImage(dimensions.width, dimensions.height)) {
          return shownAsIs;
        }
        // Reduced once already for these bytes: reused when it fills this tile.
        const known = inlinePreviews.get(cached);
        const knownResolved: ImageContentResolvedSrc | undefined = known && {
          blob: known.blob,
          bytes: known.blob.size,
          cacheKey: known.cacheKey,
          originalCacheKey,
          downscaled: true,
          preview: previewShapes.get(known.blob),
        };
        if (
          knownResolved &&
          known &&
          (known.cacheKey === previewCacheKey ||
            (dimensions && previewFits(known, dimensions, previewBox)))
        ) {
          return knownResolved;
        }
        // What is shown meanwhile, at once: the original, decoded already,
        // or the reduced copy made for a smaller tile.
        const make = async (): Promise<ImageContentResolvedSrc | undefined> => {
          // Made meanwhile for these bytes (the tile mounted again).
          const made = inlinePreviews.get(cached);
          if (made && made !== known && made.cacheKey === previewCacheKey) {
            return {
              blob: made.blob,
              bytes: made.blob.size,
              cacheKey: made.cacheKey,
              originalCacheKey,
              downscaled: true,
              preview: previewShapes.get(made.blob),
            };
          }
          const reduced = await downscaleInlineImage(display, {
            sourceKind: preferredSource.kind,
            knownAnimated: originalImageIsAnimated,
            mimeType: preferredSource.mimeType ?? display.type,
            body,
            naturalWidth: dimensions?.width,
            naturalHeight: dimensions?.height,
            box: previewBox,
          });
          if (!reduced.downscaled || !reduced.width || !reduced.height) return undefined;
          const shape: InlinePreviewShape = {
            width: reduced.width,
            height: reduced.height,
            natural: dimensions,
            madeFor: previewBox,
          };
          cacheMedia('thumbnail', previewCacheKey, reduced.blob);
          previewShapes.set(reduced.blob, shape);
          inlinePreviews.set(cached, {
            blob: reduced.blob,
            cacheKey: previewCacheKey,
            width: reduced.width,
            height: reduced.height,
          });
          return {
            blob: reduced.blob,
            bytes: reduced.blob.size,
            cacheKey: previewCacheKey,
            originalCacheKey,
            downscaled: true,
            preview: shape,
          };
        };
        return { ...(knownResolved ?? shownAsIs), reduction: { make } };
      };

      if (parsedEncInfo && memoryCacheKey) {
        const cacheKey = memoryCacheKey;
        const previewCacheKey = previewScope
          ? buildMediaCacheKey({
              url: mediaUrl,
              mimeType: preferredSource.mimeType,
              encInfo: parsedEncInfo,
              scope: previewScope,
            })
          : undefined;
        const preview = cachedInlinePreview(previewCacheKey, cacheKey);
        if (preview) return preview;
        const cached = await loadCachedMedia(mediaPool, cacheKey, async () => {
          const fileContent = await downloadDecryptedMedia(
            mediaUrl,
            preferredSource.mimeType ?? FALLBACK_MIMETYPE,
            parsedEncInfo,
            mx.getAccessToken()
          );
          // The webview can't render image/heic; transcode to JPEG for display.
          return maybeDecodeHeicForDisplay(fileContent);
        });
        const { blob: display, dimensions } = await decodedPicture(cached, cacheKey);
        return maybeDownscaleForInline(cached, display, cacheKey, previewCacheKey, dimensions);
      }
      if (memoryCacheKey) {
        const cacheKey = memoryCacheKey;
        const previewCacheKey = previewScope
          ? buildMediaCacheKey({
              url: mediaUrl,
              mimeType: preferredSource.mimeType,
              scope: previewScope,
            })
          : undefined;
        const preview = cachedInlinePreview(previewCacheKey, cacheKey);
        if (preview) return preview;
        const cached = await loadCachedMedia(mediaPool, cacheKey, async () => {
          const fileContent = await downloadMedia(mediaUrl, mx.getAccessToken());
          return maybeDecodeHeicForDisplay(fileContent);
        });
        const { blob: display, dimensions } = await decodedPicture(cached, cacheKey);
        return maybeDownscaleForInline(cached, display, cacheKey, previewCacheKey, dimensions);
      }
      // Anonymous media: only fetch bytes when we must decode HEIC ourselves;
      // otherwise hand the plain URL straight to the <img>.
      if (isHeicMimeType(preferredSource.mimeType)) {
        const cacheKey = buildMediaCacheKey({
          url: mediaUrl,
          mimeType: preferredSource.mimeType,
        });
        const previewCacheKey = previewScope
          ? buildMediaCacheKey({
              url: mediaUrl,
              mimeType: preferredSource.mimeType,
              scope: previewScope,
            })
          : undefined;
        const preview = cachedInlinePreview(previewCacheKey, cacheKey);
        if (preview) return preview;
        const display = await loadCachedMedia(mediaPool, cacheKey, async () => {
          const response = await fetch(mediaUrl);
          return receivedImage(await maybeDecodeHeicForDisplay(await response.blob()));
        });
        return maybeDownscaleForInline(display, display, cacheKey, previewCacheKey);
      }
      return { src: mediaUrl };
    }, [
      mx,
      mediaUrl,
      memoryCacheKey,
      preferredSource,
      encInfoKey,
      mediaPool,
      originalImageIsAnimated,
      body,
    ]);
    // No reduced copy is made while a picture loads, nor a picture near the
    // screen loaded while one on it does (see `pictureLoadOrder`).
    const [srcState, loadSrc] = useAsyncCallback(
      useCallback(async (): Promise<ImageContentResolvedSrc> => {
        const ended = pictureLoadStarted(onScreenRef.current);
        try {
          return await resolveSrc();
        } finally {
          ended();
        }
      }, [resolveSrc])
    );

    const reloadSrc = useCallback(() => {
      setPendingKey(requestKey);
      loadSrc().catch(() => undefined);
    }, [requestKey, loadSrc]);
    const reloadSrcRef = useRef(reloadSrc);
    reloadSrcRef.current = reloadSrc;
    // Whether the picture could not be had or shown, as last rendered.
    const lackingRef = useRef(false);
    const retry = useMediaRetry(requestKey, reloadSrc, () => lackingRef.current);
    const mediaKind = preferredSource.kind === 'thumbnail' ? 'thumbnail' : 'image';

    const loadCurrentSrc = useCallback(() => {
      if (cachedPack) {
        loadPackDisplay();
        return;
      }
      setPendingKey(requestKey);
      loadSrc().catch(() => undefined);
    }, [requestKey, loadSrc, cachedPack, loadPackDisplay]);

    useEffect(() => {
      setLoad(false);
      setError(false);
      setBroken(undefined);
    }, [requestKey]);

    useEffect(() => {
      if (!autoPlay || cachedPack) return;
      // Wait until the tile enters the near-viewport zone before kicking off
      // initial download/decode; once latched, nearViewport never resets.
      if (!nearViewport) return;
      // Which form to ask for is known in a moment: asked once, in it.
      if (awaitingForm) return;
      if (autoLoadedKey === requestKey) return;
      setAutoLoadedKey(requestKey);
      loadCurrentSrc();
    }, [
      autoPlay,
      nearViewport,
      autoLoadedKey,
      requestKey,
      loadCurrentSrc,
      cachedPack,
      awaitingForm,
    ]);

    // Auto-load flipped off mid-session (the per-room switch arriving via
    // account-data sync, or the user toggling the setting): re-gate content
    // that only auto-load revealed, so already-rendered images don't stay
    // visible in a room whose media was just disabled. A manual per-image
    // load (which never sets autoLoadedKey) stays visible.
    useEffect(() => {
      if (autoPlay || autoLoadedKey === undefined) return;
      setAutoLoadedKey(undefined);
      setPendingKey(undefined);
      setLoad(false);
      setError(false);
      setResolved(undefined);
    }, [autoPlay, autoLoadedKey]);

    useEffect(() => {
      if (srcState.status !== AsyncStatus.Success || !pendingKey) return;
      diagnostics.mediaLoaded(mediaKind);
      // New bytes, or the same address again: the image tries them.
      setBroken(undefined);
      setResolved((current) => {
        if (
          current?.key === pendingKey &&
          current.src === srcState.data.src &&
          current.blob === srcState.data.blob
        ) {
          return current;
        }
        return { key: pendingKey, ...srcState.data };
      });
    }, [srcState, pendingKey, mediaKind]);

    // Shown from the memory cache from the first paint on, while the load
    // that confirms it runs, in a room whose media loads by itself.
    const cachedPicture = useMemo<ImageContentResolvedSrc | undefined>(() => {
      if (!autoPlay || cachedPack || awaitingForm || !memoryCacheKey) return undefined;
      const cached = getCachedMedia(mediaPool, memoryCacheKey);
      if (!cached) return undefined;
      if (
        preferredSource.kind === 'full' &&
        !originalImageIsAnimated &&
        !refusedPreviews.has(memoryCacheKey)
      ) {
        // Shown at once, whatever tile it was made for: a tile it does not
        // fill has it made again (see below) while it shows, as an empty
        // tile or the original's full decode would be worse.
        const preview = inlinePreviews.get(cached);
        if (preview) {
          return {
            blob: preview.blob,
            bytes: preview.blob.size,
            cacheKey: preview.cacheKey,
            originalCacheKey: memoryCacheKey,
            downscaled: true,
            preview: previewShapes.get(preview.blob),
          };
        }
      }
      const decoded = decodedPictures.get(cached);
      return decoded
        ? { blob: decoded.blob, bytes: decoded.blob.size, cacheKey: memoryCacheKey }
        : undefined;
    }, [
      autoPlay,
      cachedPack,
      awaitingForm,
      memoryCacheKey,
      mediaPool,
      preferredSource.kind,
      originalImageIsAnimated,
    ]);
    // The bytes shown: their object URL lives while this picture shows them
    // (`useObjectUrl`), whatever a cache drops meanwhile.
    let currentResolved: ImageContentResolvedSrc | undefined;
    if (pendingKey === requestKey && srcState.status === AsyncStatus.Success) {
      currentResolved = srcState.data;
    } else if (resolved?.key === requestKey) currentResolved = resolved;
    else if (cachedPicture) {
      currentResolved = cachedPicture;
    }
    // The reduced copy still to be made of what shows is made in its turn,
    // and replaces it then.
    const [reducedShown, setReducedShown] = useState<{
      reduction: InlineReduction;
      data: ImageContentResolvedSrc;
    }>();
    const reduction = currentResolved?.reduction;
    useEffect(() => {
      if (!reduction) return undefined;
      let live = true;
      // Made also once the tile is gone (the room was left before its turn):
      // the picture then shows reduced at once the next time.
      queueReduction(async () => {
        const data = await reduction.make();
        if (live && data) setReducedShown({ reduction, data });
      });
      return () => {
        live = false;
      };
    }, [reduction]);
    if (
      reducedShown &&
      reduction === reducedShown.reduction &&
      !(
        reducedShown.data.originalCacheKey &&
        refusedPreviews.has(reducedShown.data.originalCacheKey)
      )
    ) {
      currentResolved = reducedShown.data;
    }
    // Someone who asked for less motion sees it move under the pointer only.
    const shownBlob = useStillPicture(currentResolved?.blob, reducedMotion && !pointedAt);
    const drawingStill = !!currentResolved?.blob && !shownBlob;
    const objectSrc = useObjectUrl(shownBlob);
    const resolvedSrc = objectSrc ?? currentResolved?.src;
    const requestInFlight =
      !cachedPack &&
      (drawingStill || (pendingKey === requestKey && srcState.status === AsyncStatus.Loading));

    // A reduced picture is made for the tile as it was when it loaded. A tile
    // that has grown since (a wider window, a denser screen, a size that was
    // not measured yet) has it made again once it would be stretched; never
    // for a tile that shrank. The picture shown stays until the new one
    // replaces it in the same image, which keeps it until that has decoded.
    const shownPreview = currentResolved?.downscaled ? currentResolved.preview : undefined;
    const tileBox = useTilePreviewBox(rootElement, !!shownPreview);
    const previewAskedRef = useRef<string | undefined>(undefined);
    useEffect(() => {
      if (!tileBox || !shownPreview || requestInFlight) return;
      if (inlinePreviewSufficient(shownPreview, tileBox)) return;
      // Once for each tile size: a new picture that is still not enough (the
      // original could not be reduced again) is not asked for over and over.
      const asked = `${requestKey}|${tileBox.width}x${tileBox.height}`;
      if (previewAskedRef.current === asked) return;
      previewAskedRef.current = asked;
      reloadSrcRef.current();
    }, [tileBox, shownPreview, requestInFlight, requestKey]);
    const requestFailed = cachedPack
      ? packDisplay.error
      : pendingKey === requestKey && srcState.status === AsyncStatus.Error;
    const tooLargeToShow =
      !cachedPack &&
      pendingKey === requestKey &&
      srcState.status === AsyncStatus.Error &&
      srcState.error instanceof MediaTooLargeError;
    // The file is no picture, whatever its message says: it is not asked for
    // again, and the view around it offers it as a file.
    const notAPicture =
      !cachedPack &&
      pendingKey === requestKey &&
      srcState.status === AsyncStatus.Error &&
      srcState.error instanceof NotAPictureError;
    const explicitThumbnail =
      preferredSource.kind === 'thumbnail' && !generatedThumbnail ? preferredSource.url : undefined;
    const onNotAPictureRef = useRef(onNotAPicture);
    onNotAPictureRef.current = onNotAPicture;
    useEffect(() => {
      if (!notAPicture || generatedThumbnail) return;
      if (explicitThumbnail !== undefined) setRefusedThumbnail(explicitThumbnail);
      else onNotAPictureRef.current?.();
    }, [notAPicture, generatedThumbnail, explicitThumbnail]);
    useEffect(() => {
      if (requestFailed && generatedThumbnail && !tooLargeToShow) {
        setGeneratedThumbnailFailed(true);
      }
    }, [requestFailed, generatedThumbnail, tooLargeToShow]);
    // A picture that could not be had is asked for again by itself, a few
    // times, unless the homeserver said it never will be (gone, refused,
    // too large); then Retry is offered.
    const failure =
      !cachedPack && pendingKey === requestKey && srcState.status === AsyncStatus.Error
        ? srcState.error
        : undefined;
    const retryRef = useRef(retry);
    retryRef.current = retry;
    useEffect(() => {
      // Once per failure.
      if (failure === undefined || generatedThumbnail) return;
      const cause = mediaFailureCause(failure);
      diagnostics.mediaFailed(mediaKind, cause, retryRef.current.tries);
      if (!mediaFailureLasting(cause)) retryRef.current.schedule();
    }, [failure, generatedThumbnail, mediaKind]);

    const handleLoad = () => {
      setLoad(true);
      if (retry.tries > 0) diagnostics.mediaHealed(mediaKind, retry.tries);
      retry.reset();
    };
    const handleRetry = () => {
      if (cachedPack) {
        loadPackDisplay();
        return;
      }
      retry.reset();
      setError(false);
      setBroken(undefined);
      if (currentResolved?.cacheKey) invalidateCachedMedia(currentResolved.cacheKey);
      // Only the reduced picture failed: the original bytes are kept and shown.
      if (currentResolved?.downscaled && currentResolved.originalCacheKey) {
        refusedPreviews.add(currentResolved.originalCacheKey);
      } else if (
        currentResolved?.originalCacheKey &&
        currentResolved.originalCacheKey !== currentResolved.cacheKey
      ) {
        invalidateCachedMedia(currentResolved.originalCacheKey);
      }
      reloadSrc();
    };
    const handleError = (failedSrc: string) => {
      if (generatedThumbnail) {
        setGeneratedThumbnailFailed(true);
        return;
      }
      setLoad(false);
      if (cachedPack) {
        setError(true);
        return;
      }
      // Never left showing a broken picture: the image is taken away, the
      // bytes that did not show are dropped, and they are fetched again.
      const revoked = failedSrc.startsWith('blob:') && !objectUrlAlive(failedSrc);
      diagnostics.imageBroken(mediaKind, revoked ? 'revoked' : 'undecodable', retry.tries);
      setBroken(failedSrc);
      if (currentResolved?.cacheKey) invalidateCachedMedia(currentResolved.cacheKey);
      if (currentResolved?.downscaled && currentResolved.originalCacheKey) {
        // Only the reduced picture failed: the original, still held, is kept.
        // A reduced picture that does not decode is not made again, and the
        // original shows at once, without downloading it again.
        if (!revoked) {
          refusedPreviews.add(currentResolved.originalCacheKey);
          reloadSrc();
          return;
        }
      } else if (
        currentResolved?.originalCacheKey &&
        currentResolved.originalCacheKey !== currentResolved.cacheKey
      ) {
        invalidateCachedMedia(currentResolved.originalCacheKey);
      }
      if (!retry.schedule()) setError(true);
    };
    // The picture itself is asked for at once when its thumbnail was asked
    // for by hand.
    useEffect(() => {
      if ((!generatedThumbnailFailed && refusedThumbnail === undefined) || autoPlay) return;
      if (pendingKey === undefined || pendingKey === requestKey) return;
      loadCurrentSrc();
    }, [
      generatedThumbnailFailed,
      refusedThumbnail,
      autoPlay,
      pendingKey,
      requestKey,
      loadCurrentSrc,
    ]);
    const unbroken = resolvedSrc !== undefined && resolvedSrc === broken ? undefined : resolvedSrc;
    const srcForCurrent = cachedPack ? packDisplay.src : unbroken;
    // What the image shows: a new picture (one made again for a grown tile,
    // or the confirmed one after the cached one) replaces the one shown only
    // once it has decoded, so the tile is never empty in between.
    const paintedSrc = useSwapWhenDecoded(cachedPack ? undefined : srcForCurrent);
    const imageSrc = cachedPack ? srcForCurrent : paintedSrc;
    // Fetching again by itself after a failure: said on the picture.
    const retrying =
      !cachedPack && !srcForCurrent && (retry.waiting || (retry.tries > 0 && requestInFlight));
    const lacking = (error || requestFailed) && !tooLargeToShow && !notAPicture && !srcForCurrent;
    lackingRef.current = lacking;
    const resolvedBytesForCurrent =
      typeof currentResolved?.bytes === 'number' ? currentResolved.bytes : undefined;
    const metadataSizeForCurrent = useMemo(() => {
      if (!info) return undefined;
      if (preferredSource.kind === 'thumbnail') {
        if (typeof info.thumbnail_info?.size === 'number') {
          return info.thumbnail_info.size;
        }
        if (typeof info.size === 'number') {
          return info.size;
        }
        return undefined;
      }
      return info.size;
    }, [info, preferredSource.kind]);
    const developerSizeBytes = showDeveloperTools
      ? resolvedBytesForCurrent ?? metadataSizeForCurrent
      : undefined;
    const developerSizeLabel =
      typeof developerSizeBytes === 'number' ? bytesToSize(developerSizeBytes) : undefined;
    const developerSourceLabel =
      developerSizeLabel && preferredSource.kind === 'thumbnail' ? 'Thumb' : 'Orig';
    const developerBadgeLabel =
      developerSizeLabel && developerSourceLabel
        ? `${developerSourceLabel} · ${developerSizeLabel}`
        : undefined;

    // Revealing records a rule reveal (spoiler / filter) or drops a manual
    // hide; either way it is remembered, so the image does not re-blur when
    // the row remounts or the viewer opens on it.
    const handleReveal = () => {
      visibility.reveal();
      if (!srcForCurrent && !requestInFlight) {
        loadCurrentSrc();
      }
    };
    const revealChipLabel = visibility.label;
    const revealTooltipText = visibility.tooltip;
    const hideTooltipText = mediaHideActionTooltip(visibility.hideAction, visibility.reason);

    const original = useMemo<StartDownloadParams | undefined>(() => {
      const src = mxcUrlToHttp(shownUrls, url, useAuthentication);
      if (!src) return undefined;
      return {
        src,
        encInfo,
        mimeType: mimeType ?? info?.mimetype,
        filename,
        body,
        stableId: mediaStableId(encInfo, url),
        nameUrl: url,
        kind: 'image',
        size: typeof info?.size === 'number' ? info.size : undefined,
      };
    }, [shownUrls, url, useAuthentication, encInfo, mimeType, info, filename, body]);

    const [viewerOriginalBlob, setViewerOriginalBlob] = useState<Blob>();
    useEffect(() => {
      if (
        !viewer ||
        onImageViewerOpen ||
        onImageViewerRequest ||
        !currentResolved?.downscaled ||
        !currentResolved.originalCacheKey
      ) {
        setViewerOriginalBlob(undefined);
        return undefined;
      }
      const origKey = currentResolved.originalCacheKey;
      const parsedEncInfo = encInfoKey
        ? (JSON.parse(encInfoKey) as EncryptedAttachmentInfo)
        : undefined;
      let cancelled = false;
      (async () => {
        try {
          const originalMediaUrl = mxcUrlToHttp(shownUrls, url, useAuthentication);
          if (!originalMediaUrl) return;
          const loaded =
            getCachedMedia('full', origKey) ??
            (await loadCachedMedia('full', origKey, async () => {
              if (parsedEncInfo) {
                const fileContent = await downloadDecryptedMedia(
                  originalMediaUrl,
                  mimeType ?? FALLBACK_MIMETYPE,
                  parsedEncInfo,
                  mx.getAccessToken()
                );
                return maybeDecodeHeicForDisplay(fileContent);
              }
              if (useAuthentication || isAppMediaUrl(originalMediaUrl)) {
                const fileContent = await downloadMedia(originalMediaUrl, mx.getAccessToken());
                return maybeDecodeHeicForDisplay(fileContent);
              }
              const response = await fetch(originalMediaUrl);
              return maybeDecodeHeicForDisplay(await response.blob());
            }));
          const display = await receivedImage(loaded);
          if (!cancelled) setViewerOriginalBlob(display);
        } catch {
          /* Keep showing the already-loaded preview if full original cannot be reloaded. */
        }
      })();
      return () => {
        cancelled = true;
      };
    }, [
      viewer,
      onImageViewerOpen,
      onImageViewerRequest,
      currentResolved?.downscaled,
      currentResolved?.originalCacheKey,
      shownUrls,
      url,
      useAuthentication,
      encInfoKey,
      mimeType,
      mx,
    ]);
    const viewerOriginalSrc = useObjectUrl(
      viewer ? viewerOriginalBlob ?? currentResolved?.blob : undefined
    );
    const openViewer = (src: string) => {
      if (onImageViewerRequest) onImageViewerRequest(body);
      else if (onImageViewerOpen) onImageViewerOpen(src, body);
      else setViewer(true);
    };

    return (
      <Box
        className={classNames(css.RelativeBase, className)}
        // A tap sends mouse events too: what they brought up would stay on the
        // picture, and WebKit would take the first tap for it alone.
        onPointerEnter={(event) => {
          if (event.pointerType === 'touch') return;
          setHovered(true);
          setPointedAt(true);
        }}
        onPointerLeave={() => {
          setHovered(false);
          setPointedAt(false);
        }}
        onFocus={() => setHovered(true)}
        onBlur={() => setHovered(false)}
        {...props}
        ref={elementRef}
      >
        {typeof srcForCurrent === 'string' && !onImageViewerOpen && !onImageViewerRequest && (
          <AttachmentViewerOverlay open={viewer} requestClose={() => setViewer(false)}>
            {renderViewer({
              src: viewerOriginalSrc ?? srcForCurrent,
              alt: body,
              requestClose: () => setViewer(false),
              original,
            })}
          </AttachmentViewerOverlay>
        )}
        {typeof blurHash === 'string' && !load && (
          <BlurhashCanvas
            style={{ width: '100%', height: '100%' }}
            width={32}
            height={32}
            hash={blurHash}
            punch={1}
          />
        )}
        {(cachedPack || !autoPlay) &&
          !blurred &&
          !srcForCurrent &&
          !requestInFlight &&
          !requestFailed && (
            <Box className={css.AbsoluteContainer} alignItems="Center" justifyContent="Center">
              <Button
                variant="Secondary"
                fill="Solid"
                radii="300"
                size="300"
                onClick={loadCurrentSrc}
                before={<Icon size="Inherit" src={Icons.Photo} filled />}
              >
                <Text size="B300">View</Text>
              </Button>
            </Box>
          )}
        {typeof srcForCurrent === 'string' && typeof imageSrc === 'string' && (
          <Box className={classNames(css.AbsoluteContainer, blurred && css.Blur)}>
            {cachedPack && packDisplay.poster && packDisplay.poster !== srcForCurrent && (
              <img
                src={packDisplay.poster}
                alt=""
                aria-hidden
                data-pack-poster
                decoding="async"
                style={{
                  position: 'absolute',
                  inset: 0,
                  width: '100%',
                  height: '100%',
                  objectFit: 'contain',
                  pointerEvents: 'none',
                  // Positioned posters paint above the normal-flow image.
                  // Retire the still frame once playback is ready, including
                  // transparent animations that must reveal the background.
                  visibility: packReady === srcForCurrent ? 'hidden' : undefined,
                }}
              />
            )}
            {renderImage({
              alt: body,
              title: body,
              src: imageSrc,
              loading: 'lazy',
              decoding: 'async',
              style:
                cachedPack && packDisplay.poster && packDisplay.poster !== srcForCurrent
                  ? { opacity: packReady === srcForCurrent ? 1 : 0 }
                  : undefined,
              onLoad: () => {
                handleLoad();
                if (cachedPack) setPackReady(srcForCurrent);
              },
              onError: () => {
                handleError(imageSrc);
                if (cachedPack) packDisplay.onError(srcForCurrent);
              },
              onClick: () => openViewer(imageSrc),
              // Under the blur only the chip that reveals it is a control.
              ...(blurred
                ? { tabIndex: -1 }
                : {
                    role: 'button' as const,
                    'aria-label': body || 'Picture',
                    onKeyDown: onEnterOrSpace(() => openViewer(imageSrc)),
                    tabIndex: 0,
                  }),
            })}
          </Box>
        )}
        {blurred && !error && srcState.status !== AsyncStatus.Error && (
          // The whole blurred area reveals on click/tap — the small chip alone
          // is a frustrating touch target on mobile. The chip stays as the
          // visible affordance and keyboard/screen-reader control; its
          // activation bubbles up to this handler.
          // eslint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events
          <Box
            className={css.AbsoluteContainer}
            style={{ cursor: 'pointer' }}
            alignItems="Center"
            justifyContent="Center"
            onClick={handleReveal}
          >
            <TooltipProvider
              tooltip={
                typeof revealTooltipText === 'string' && (
                  <Tooltip variant="Secondary">
                    <Text>{revealTooltipText}</Text>
                  </Tooltip>
                )
              }
              position="Top"
              align="Center"
            >
              {(triggerRef) => (
                <Chip ref={triggerRef} variant="Secondary" radii="Pill" size="500" outlined>
                  <Text size="B300">{revealChipLabel}</Text>
                </Chip>
              )}
            </TooltipProvider>
          </Box>
        )}
        {lacking && retry.disconnected && (
          <Box
            className={css.AbsoluteContainer}
            alignItems="Center"
            justifyContent="Center"
            data-media-offline
          >
            <Text size="T200" align="Center">
              No connection. This loads by itself later.
            </Text>
          </Box>
        )}
        {(requestInFlight || (retrying && !(lacking && retry.disconnected))) &&
          !load &&
          !blurred &&
          !srcForCurrent && (
            <Box
              className={css.AbsoluteContainer}
              direction="Column"
              alignItems="Center"
              justifyContent="Center"
              gap="200"
              data-media-retrying={retrying || undefined}
            >
              <Spinner variant="Secondary" />
              {retrying && <Text size="T200">Trying again…</Text>}
            </Box>
          )}
        {tooLargeToShow && !srcForCurrent && (
          <Box className={css.AbsoluteContainer} alignItems="Center" justifyContent="Center">
            <Text size="T300">Too large to preview</Text>
          </Box>
        )}
        {notAPicture && !srcForCurrent && (
          <Box className={css.AbsoluteContainer} alignItems="Center" justifyContent="Center">
            <Text size="T300">No preview</Text>
          </Box>
        )}
        {lacking && !retrying && !retry.disconnected && (
          <Box className={css.AbsoluteContainer} alignItems="Center" justifyContent="Center">
            <TooltipProvider
              tooltip={
                <Tooltip variant="Critical">
                  <Text>Failed to load image!</Text>
                </Tooltip>
              }
              position="Top"
              align="Center"
            >
              {(triggerRef) => (
                <Button
                  ref={triggerRef}
                  size="300"
                  variant="Critical"
                  fill="Soft"
                  outlined
                  radii="300"
                  onClick={handleRetry}
                  before={<Icon size="Inherit" src={Icons.Warning} filled />}
                >
                  <Text size="B300">Retry</Text>
                </Button>
              )}
            </TooltipProvider>
          </Box>
        )}
        {hovered && !blurred && typeof srcForCurrent === 'string' && visibility.hideLabel && (
          <Box className={css.HideCorner}>
            <TooltipProvider
              tooltip={
                <Tooltip variant="Secondary">
                  <Text>{hideTooltipText}</Text>
                </Tooltip>
              }
              position="Bottom"
              align="Start"
            >
              {(triggerRef) => (
                <IconButton
                  ref={triggerRef}
                  size="300"
                  radii="Pill"
                  variant="Secondary"
                  onClick={visibility.hide}
                  aria-label={visibility.hideLabel}
                >
                  <Icon size="100" src={Icons.Cross} />
                </IconButton>
              )}
            </TooltipProvider>
          </Box>
        )}
        {!load && typeof info?.size === 'number' && (
          <Box className={css.AbsoluteFooter} justifyContent="End" alignContent="Center" gap="200">
            <Badge variant="Secondary" fill="Soft">
              <Text size="L400">{bytesToSize(info.size)}</Text>
            </Badge>
          </Box>
        )}
        {developerBadgeLabel && !hovered && (
          <Box className={css.DeveloperSize}>
            <Badge variant="Secondary" fill="Soft">
              <Text size="T200">{developerBadgeLabel}</Text>
            </Badge>
          </Box>
        )}
      </Box>
    );
  }
);
