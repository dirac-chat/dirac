import React, { ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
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
import { BlurhashCanvas } from 'react-blurhash';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { useCachedMediaSrc } from '../../../hooks/useCachedMediaSrc';
import {
  IImageInfo,
  IThumbnailContent,
  MATRIX_BLUR_HASH_PROPERTY_NAME,
  MATRIX_IMAGE_ANIMATED_PROPERTY_NAME,
} from '../../../../types/matrix/common';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { isAppMediaUrl, receivedImage } from '../../../utils/media/receivedMedia';
import { useShownMediaUrls } from '../../../hooks/useMediaShownFor';
import { useMediaClient } from '../../../hooks/useMediaClient';
import * as css from './style.css';
import { bytesToSize } from '../../../utils/common';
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
import { buildMediaCacheKey, loadCachedMedia, MediaPool } from '../../../utils/media-cache';
import { useMediaAuthentication } from '../../../hooks/useMediaAuthentication';
import {
  decodeHeicToDisplayBlob,
  isHeicMimeType,
  maybeDecodeHeicForDisplay,
} from '../../../utils/media/codecs/heicCodec';
import { AttachmentViewerOverlay } from '../../attachment-viewer';
import { StartDownloadParams } from '../../../hooks/useMediaDownload';
import { mediaStableId } from '../../../utils/downloadName';
import { validBlurHash } from '../../../utils/blurHash';
import { hiddenMediaKey, revealedMediaKey } from '../../../state/hiddenMedia';
import { useMediaVisibility } from '../../../state/hooks/hiddenMedia';
import { mediaHideActionTooltip } from '../../../state/mediaVisibility';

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
  tabIndex: number;
};
export type ImageThumbnailPreference = {
  width: number;
  height: number;
  resizeMethod?: string;
};

type ImageContentResolvedSrc = {
  src: string;
  owned: boolean;
  bytes?: number;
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
  thumbnailPreference?: ImageThumbnailPreference;
  renderViewer: (props: RenderViewerProps) => ReactNode;
  renderImage: (props: RenderImageProps) => ReactNode;
  showDeveloperTools?: boolean;
};

const ANIMATED_IMAGE_INLINE_SIZE_LIMIT = 8 * 1024 * 1024;
const ANIMATED_IMAGE_INLINE_PIXEL_LIMIT = 20_000_000;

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
    const elementRef = useCallback(
      (node: HTMLDivElement | null) => {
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
    const originalImageIsSmallEnoughToAnimate = useMemo(() => {
      if (!originalImageIsAnimated) return false;
      if (typeof info?.size !== 'number' || info.size > ANIMATED_IMAGE_INLINE_SIZE_LIMIT)
        return false;
      if (typeof info.w !== 'number' || typeof info.h !== 'number') return true;
      return info.w * info.h <= ANIMATED_IMAGE_INLINE_PIXEL_LIMIT;
    }, [info?.h, info?.size, info?.w, originalImageIsAnimated]);
    // A thumbnail the homeserver could not make (Synapse makes none of a HEIC
    // picture, for one) gives way to the picture itself.
    const [generatedThumbnailFailed, setGeneratedThumbnailFailed] = useState(false);
    const preferredSource = useMemo<ImageContentSource>(() => {
      const thumbnailUrl = info?.thumbnail_file?.url ?? info?.thumbnail_url;
      const hasExplicitThumbnail = typeof thumbnailUrl === 'string';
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
    const [resolved, setResolved] = useState<{
      key: string;
      src: string;
      owned: boolean;
      bytes?: number;
    }>();

    // Which in-memory pool (see ../../../utils/media-cache) this render's
    // bytes belong to: a thumbnail_file/generated-thumbnail source is small
    // and reused often (the gallery strip re-shows the same tile), so it
    // gets the 'thumbnail' pool; a full/original source — the eventual
    // viewer main image, or a tile with no usable thumbnail — gets 'full'.
    // Kept as its own pool so a burst of one kind can never evict the other.
    const mediaPool: MediaPool = preferredSource.kind === 'thumbnail' ? 'thumbnail' : 'full';

    const [srcState, loadSrc] = useAsyncCallback(
      useCallback(async (): Promise<ImageContentResolvedSrc> => {
        const mediaUrl = mxcUrlToHttp(
          shownUrls,
          preferredSource.url,
          useAuthentication,
          preferredSource.width,
          preferredSource.height,
          preferredSource.resizeMethod
        );
        if (!mediaUrl) throw new Error('Invalid media URL');
        const parsedEncInfo = encInfoKey
          ? (JSON.parse(encInfoKey) as EncryptedAttachmentInfo)
          : undefined;
        if (parsedEncInfo) {
          const cacheKey = buildMediaCacheKey({
            url: mediaUrl,
            mimeType: preferredSource.mimeType,
            encInfo: parsedEncInfo,
          });
          const cached = await loadCachedMedia(mediaPool, cacheKey, async () => {
            const fileContent = await downloadDecryptedMedia(
              mediaUrl,
              preferredSource.mimeType ?? FALLBACK_MIMETYPE,
              parsedEncInfo,
              mx.getAccessToken()
            );
            // The webview can't render image/heic; transcode to JPEG for display.
            return maybeDecodeHeicForDisplay(fileContent, preferredSource.mimeType);
          });
          const display = await receivedImage(cached, preferredSource.mimeType);
          return { src: URL.createObjectURL(display), owned: true, bytes: display.size };
        }
        if (useAuthentication || isAppMediaUrl(mediaUrl)) {
          const cacheKey = buildMediaCacheKey({
            url: mediaUrl,
            mimeType: preferredSource.mimeType,
          });
          const cached = await loadCachedMedia(mediaPool, cacheKey, async () => {
            const fileContent = await downloadMedia(mediaUrl, mx.getAccessToken());
            return maybeDecodeHeicForDisplay(fileContent, preferredSource.mimeType);
          });
          const display = await receivedImage(cached, preferredSource.mimeType);
          return { src: URL.createObjectURL(display), owned: true, bytes: display.size };
        }
        // Anonymous media: only fetch bytes when we must decode HEIC ourselves;
        // otherwise hand the plain URL straight to the <img>.
        if (isHeicMimeType(preferredSource.mimeType)) {
          const cacheKey = buildMediaCacheKey({
            url: mediaUrl,
            mimeType: preferredSource.mimeType,
          });
          const display = await loadCachedMedia(mediaPool, cacheKey, async () => {
            const response = await fetch(mediaUrl);
            return decodeHeicToDisplayBlob(await response.blob());
          });
          return { src: URL.createObjectURL(display), owned: true, bytes: display.size };
        }
        return { src: mediaUrl, owned: false };
      }, [mx, shownUrls, preferredSource, useAuthentication, encInfoKey, mediaPool])
    );

    const handleLoad = () => {
      setLoad(true);
    };
    const handleError = () => {
      if (generatedThumbnail) {
        setGeneratedThumbnailFailed(true);
        return;
      }
      setLoad(false);
      setError(true);
    };

    const handleRetry = () => {
      if (cachedPack) {
        loadPackDisplay();
        return;
      }
      setError(false);
      setPendingKey(requestKey);
      loadSrc().catch(() => undefined);
    };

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
    }, [requestKey]);

    useEffect(() => {
      if (!autoPlay || cachedPack) return;
      if (autoLoadedKey === requestKey) return;
      setAutoLoadedKey(requestKey);
      loadCurrentSrc();
    }, [autoPlay, autoLoadedKey, requestKey, loadCurrentSrc, cachedPack]);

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
      setResolved((current) => {
        if (
          current?.key === pendingKey &&
          current.src === srcState.data.src &&
          current.owned === srcState.data.owned
        ) {
          return current;
        }
        if (current?.owned) {
          URL.revokeObjectURL(current.src);
        }
        return {
          key: pendingKey,
          src: srcState.data.src,
          owned: srcState.data.owned,
          bytes: srcState.data.bytes,
        };
      });
    }, [srcState, pendingKey]);

    useEffect(
      () => () => {
        if (resolved?.owned) {
          URL.revokeObjectURL(resolved.src);
        }
      },
      [resolved]
    );

    const resolvedForCurrent = resolved?.key === requestKey ? resolved.src : undefined;
    const successForCurrent =
      pendingKey === requestKey && srcState.status === AsyncStatus.Success
        ? srcState.data.src
        : undefined;
    const requestInFlight =
      !cachedPack && pendingKey === requestKey && srcState.status === AsyncStatus.Loading;
    const requestFailed = cachedPack
      ? packDisplay.error
      : pendingKey === requestKey && srcState.status === AsyncStatus.Error;
    const tooLargeToShow =
      !cachedPack &&
      pendingKey === requestKey &&
      srcState.status === AsyncStatus.Error &&
      srcState.error instanceof MediaTooLargeError;
    useEffect(() => {
      if (requestFailed && generatedThumbnail && !tooLargeToShow) {
        setGeneratedThumbnailFailed(true);
      }
    }, [requestFailed, generatedThumbnail, tooLargeToShow]);
    // The picture itself is asked for at once when its thumbnail was asked
    // for by hand.
    useEffect(() => {
      if (!generatedThumbnailFailed || autoPlay) return;
      if (pendingKey === undefined || pendingKey === requestKey) return;
      loadCurrentSrc();
    }, [generatedThumbnailFailed, autoPlay, pendingKey, requestKey, loadCurrentSrc]);
    const srcForCurrent = cachedPack ? packDisplay.src : successForCurrent ?? resolvedForCurrent;
    const resolvedBytesForCurrent =
      resolved?.key === requestKey && typeof resolved.bytes === 'number'
        ? resolved.bytes
        : undefined;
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

    return (
      <Box
        className={classNames(css.RelativeBase, className)}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setHovered(true)}
        onBlur={() => setHovered(false)}
        {...props}
        ref={elementRef}
      >
        {typeof srcForCurrent === 'string' && !onImageViewerOpen && !onImageViewerRequest && (
          <AttachmentViewerOverlay open={viewer} requestClose={() => setViewer(false)}>
            {renderViewer({
              src: srcForCurrent,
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
        {typeof srcForCurrent === 'string' && (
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
              src: srcForCurrent,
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
                handleError();
                if (cachedPack) packDisplay.onError(srcForCurrent);
              },
              onClick: () => {
                if (onImageViewerRequest) {
                  onImageViewerRequest(body);
                  return;
                }
                if (onImageViewerOpen) {
                  onImageViewerOpen(srcForCurrent, body);
                  return;
                }
                setViewer(true);
              },
              tabIndex: 0,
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
        {requestInFlight && !load && !blurred && !srcForCurrent && (
          <Box className={css.AbsoluteContainer} alignItems="Center" justifyContent="Center">
            <Spinner variant="Secondary" />
          </Box>
        )}
        {tooLargeToShow && !srcForCurrent && (
          <Box className={css.AbsoluteContainer} alignItems="Center" justifyContent="Center">
            <Text size="T300">Too large to preview</Text>
          </Box>
        )}
        {(error || requestFailed) && !tooLargeToShow && !srcForCurrent && (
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
