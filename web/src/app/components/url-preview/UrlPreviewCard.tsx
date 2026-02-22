import React, { useCallback, useEffect, useRef, useState } from 'react';
import { IPreviewUrlResponse } from 'matrix-js-sdk';
import {
  Box,
  Icon,
  IconButton,
  Icons,
  Modal,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Scroll,
  Spinner,
  Text,
  as,
  color,
  config,
} from 'folds';
import FocusTrap from 'focus-trap-react';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { UrlPreview, UrlPreviewContent, UrlPreviewDescription } from './UrlPreview';
import {
  getIntersectionObserverEntry,
  useIntersectionObserver,
} from '../../hooks/useIntersectionObserver';
import * as css from './UrlPreviewCard.css';
import { tryDecodeURIComponent } from '../../utils/dom';
import { downloadMedia, mxcUrlToHttp } from '../../utils/matrix';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { ImageViewer } from '../image-viewer/ImageViewer';
import { ModalWide } from '../../styles/Modal.css';
import { stopPropagation } from '../../utils/keyboard';

const linkStyles = { color: color.Success.Main };

/**
 * Hook to load an image via fetch with auth headers, returning a blob URL.
 * For authenticated media endpoints, <img src> can't send Bearer tokens,
 * so we fetch manually and create a blob URL.
 */
function useAuthenticatedImgSrc(
  httpUrl: string | null,
  useAuthentication: boolean,
  accessToken: string | null
): string | null {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!httpUrl) return undefined;
    if (!useAuthentication) {
      setBlobUrl(httpUrl);
      return undefined;
    }

    let revoked = false;
    let objectUrl: string | undefined;

    downloadMedia(httpUrl, accessToken)
      .then((blob) => {
        if (revoked) return;
        if (blob.size === 0) return;
        objectUrl = URL.createObjectURL(blob);
        setBlobUrl(objectUrl);
      })
      .catch(() => {
        if (!revoked) setBlobUrl(httpUrl);
      });

    return () => {
      revoked = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [httpUrl, useAuthentication, accessToken]);

  return blobUrl;
}

/**
 * Rewrite URLs to alternative frontends that provide better embed metadata.
 * Only affects the URL sent to the preview API, not the displayed link.
 */
function getPreviewUrl(url: string): string {
  try {
    const u = new URL(url);
    if (
      u.hostname === 'x.com' ||
      u.hostname === 'www.x.com' ||
      u.hostname === 'twitter.com' ||
      u.hostname === 'www.twitter.com'
    ) {
      u.hostname = 'fxtwitter.com';
      return u.href;
    }
  } catch {
    // invalid URL, return as-is
  }
  return url;
}

/**
 * Img element that fetches authenticated media via Bearer token and displays as blob URL.
 * onResolvedClick receives the resolved (blob) URL instead of the original src.
 */
function AuthImg({
  src,
  useAuthentication: useAuth,
  accessToken,
  onResolvedClick,
  ...imgProps
}: Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'onClick'> & {
  useAuthentication: boolean;
  accessToken: string | null;
  onResolvedClick?: (resolvedSrc: string) => void;
}) {
  const blobSrc = useAuthenticatedImgSrc(src || null, useAuth, accessToken);
  const [errored, setErrored] = useState(false);
  if (!blobSrc || errored) return null;
  return (
    <img
      {...imgProps}
      src={blobSrc}
      onClick={onResolvedClick ? () => onResolvedClick(blobSrc) : undefined}
      onError={() => setErrored(true)}
    />
  );
}

function isTwitterUrl(url: string): boolean {
  return /^https?:\/\/(www\.)?(x\.com|twitter\.com)\//i.test(url);
}

function normalizeUrlLike(value: string): string {
  return tryDecodeURIComponent(value)
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');
}

function hasUsefulTitle(title: string | undefined, url: string): boolean {
  if (typeof title !== 'string') return false;
  const trimmedTitle = title.trim();
  if (!trimmedTitle) return false;
  return normalizeUrlLike(trimmedTitle) !== normalizeUrlLike(url);
}

function toPositiveNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function TwitterEmbed({
  url,
  prev,
  mx,
  useAuthentication,
  onImageClick,
}: {
  url: string;
  prev: IPreviewUrlResponse;
  mx: any;
  useAuthentication: boolean;
  onImageClick: (src: string) => void;
}) {
  const ogImage = typeof prev['og:image'] === 'string' ? prev['og:image'].trim() : '';
  const videoUrl = prev['og:video'] || prev['og:video:url'];
  const videoType = prev['og:video:type'];
  const fullImgUrl = ogImage
    ? mxcUrlToHttp(mx, ogImage, useAuthentication, undefined, undefined, undefined, false)
    : null;
  const imgSrc = useAuthenticatedImgSrc(fullImgUrl, useAuthentication, mx.getAccessToken());
  const description =
    typeof prev['og:description'] === 'string' ? prev['og:description'].trim() : '';
  const usefulTitle = hasUsefulTitle(prev['og:title'], url);
  const [imgErrored, setImgErrored] = useState(false);

  const iframeHtml = videoUrl
    ? `
    <html>
      <head>
        <meta name="referrer" content="no-referrer" />
        <style>
          body { margin: 0; background-color: #000; display: flex; align-items: center; justify-content: center; height: 100vh; overflow: hidden; }
          video { width: 100%; height: 100%; object-fit: contain; }
        </style>
      </head>
      <body>
        <video controls playsinline name="media">
          <source src="${videoUrl}" type="${videoType || 'video/mp4'}">
        </video>
      </body>
    </html>
  `
    : '';

  return (
    <UrlPreviewContent>
      <Text
        style={linkStyles}
        truncate
        as="a"
        href={url}
        target="_blank"
        rel="no-referrer"
        size="T200"
        priority="300"
      >
        {prev['og:site_name'] || 'X'} | {tryDecodeURIComponent(url)}
      </Text>
      {usefulTitle && (
        <Text truncate priority="400">
          <b>{prev['og:title']}</b>
        </Text>
      )}
      {description && (
        <Text size="T200" priority="300">
          <UrlPreviewDescription>{description}</UrlPreviewDescription>
        </Text>
      )}
      {videoUrl ? (
        <iframe
          srcDoc={iframeHtml}
          title="Video player"
          style={{
            width: '100%',
            aspectRatio: '16/9',
            maxHeight: '400px',
            border: 'none',
            borderRadius: '4px',
            marginTop: '4px',
            backgroundColor: '#000',
          }}
          allow="fullscreen; encrypted-media; picture-in-picture"
          allowFullScreen
        />
      ) : imgSrc && !imgErrored ? (
        <img
          src={imgSrc}
          alt={prev['og:title']}
          onClick={() => onImageClick(imgSrc)}
          onError={() => setImgErrored(true)}
          style={{
            maxWidth: '100%',
            maxHeight: '400px',
            borderRadius: '4px',
            marginTop: '4px',
            objectFit: 'contain',
            objectPosition: 'left top',
            width: 'auto',
            height: 'auto',
            cursor: 'pointer',
          }}
        />
      ) : null}
    </UrlPreviewContent>
  );
}

type UrlPreviewRenderContent = {
  withoutContainer: boolean;
  node: React.ReactNode;
};

export const UrlPreviewCard = as<'div', { url: string; ts: number }>(
  ({ url, ts, ...props }, ref) => {
    const mx = useMatrixClient();
    const useAuthentication = useMediaAuthentication();
    const [imgViewer, setImgViewer] = useState<string | null>(null);
    const [isExpanded, setIsExpanded] = useState(false);
    const [previewStatus, loadPreview] = useAsyncCallback(
      useCallback(() => mx.getUrlPreview(getPreviewUrl(url), ts), [url, ts, mx])
    );

    useEffect(() => {
      loadPreview();
    }, [loadPreview]);

    if (previewStatus.status === AsyncStatus.Error) return null;

    const renderContent = (prev: IPreviewUrlResponse): UrlPreviewRenderContent | null => {
      const ogImage = typeof prev['og:image'] === 'string' ? prev['og:image'].trim() : '';
      const hasImage = ogImage.length > 0;
      const imgUrl = hasImage
        ? mxcUrlToHttp(mx, ogImage, useAuthentication, 256, 256, 'scale', false)
        : null;
      const videoUrl = prev['og:video'] || prev['og:video:url'];
      const videoType = prev['og:video:type'];
      const description =
        typeof prev['og:description'] === 'string' ? prev['og:description'].trim() : '';
      const usefulTitle = hasUsefulTitle(prev['og:title'], url);
      const imgType = prev['og:image:type'];
      const isImageOnly =
        hasImage &&
        !videoUrl &&
        !description &&
        !usefulTitle &&
        ((typeof imgType === 'string' && imgType.startsWith('image/')) ||
          /\.(png|jpe?g|gif|webp|svg|avif|bmp)(\?|$)/i.test(url));

      // Twitter/X embed
      if (isTwitterUrl(url)) {
        if (!videoUrl && !hasImage && !description && !usefulTitle) return null;
        return {
          withoutContainer: false,
          node: (
            <TwitterEmbed
              url={url}
              prev={prev}
              mx={mx}
              useAuthentication={useAuthentication}
              onImageClick={setImgViewer}
            />
          ),
        };
      }

      // YouTube embed
      const ytMatch = url.match(
        /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)([\w-]+)/
      );
      if (ytMatch) {
        const videoId = ytMatch[1];
        return {
          withoutContainer: false,
          node: (
            <UrlPreviewContent>
              <Text
                style={linkStyles}
                truncate
                as="a"
                href={url}
                target="_blank"
                rel="no-referrer"
                size="T200"
                priority="300"
              >
                YouTube | {prev['og:title'] || tryDecodeURIComponent(url)}
              </Text>
              {prev['og:title'] && (
                <Text truncate priority="400">
                  <b>{prev['og:title']}</b>
                </Text>
              )}
              <iframe
                src={`https://www.youtube-nocookie.com/embed/${videoId}`}
                title={prev['og:title'] || 'YouTube video'}
                style={{
                  width: '100%',
                  aspectRatio: '16/9',
                  border: 'none',
                  borderRadius: '4px',
                  marginTop: '4px',
                }}
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                allowFullScreen
              />
            </UrlPreviewContent>
          ),
        };
      }

      if (isImageOnly) {
        const fullImgOnlyUrl = hasImage
          ? mxcUrlToHttp(mx, ogImage, useAuthentication, undefined, undefined, undefined, false)
          : null;
        const imgWidth = toPositiveNumber(prev['og:image:width']);
        const imgHeight = toPositiveNumber(prev['og:image:height']);
        const hasImageDimensions = imgWidth !== null && imgHeight !== null;
        return {
          withoutContainer: true,
          node: (
            <Box
              shrink="No"
              style={{
                width: '300px',
                maxWidth: '100%',
                maxHeight: '400px',
                borderRadius: '8px',
                overflow: 'hidden',
                lineHeight: 0,
                ...(hasImageDimensions ? { aspectRatio: `${imgWidth} / ${imgHeight}` } : {}),
              }}
            >
              <AuthImg
                useAuthentication={useAuthentication}
                accessToken={mx.getAccessToken()}
                src={fullImgOnlyUrl || imgUrl || undefined}
                alt={prev['og:title'] || tryDecodeURIComponent(url)}
                title={prev['og:title'] || tryDecodeURIComponent(url)}
                onResolvedClick={setImgViewer}
                style={{
                  display: 'block',
                  width: '100%',
                  height: hasImageDimensions ? '100%' : 'auto',
                  maxHeight: hasImageDimensions ? undefined : '400px',
                  objectFit: hasImageDimensions ? 'cover' : 'contain',
                  objectPosition: 'top',
                  cursor: 'pointer',
                }}
              />
            </Box>
          ),
        };
      }

      if (!hasImage && !videoUrl && !description && !usefulTitle) return null;

      const isLongText = description.length > 150;

      const iframeHtml = videoUrl
        ? `
        <html>
          <head>
            <meta name="referrer" content="no-referrer" />
            <style>
              body { margin: 0; background-color: #000; display: flex; align-items: center; justify-content: center; height: 100vh; overflow: hidden; }
              video { width: 100%; height: 100%; object-fit: contain; }
            </style>
          </head>
          <body>
            <video controls playsinline name="media">
              <source src="${videoUrl}" type="${videoType || 'video/mp4'}">
            </video>
          </body>
        </html>
      `
        : '';

      return {
        withoutContainer: false,
        node: (
          <>
            {imgUrl && !videoUrl && (
              <AuthImg
                useAuthentication={useAuthentication}
                accessToken={mx.getAccessToken()}
                src={imgUrl}
                alt={prev['og:title']}
                title={prev['og:title']}
                onResolvedClick={setImgViewer}
                style={{
                  cursor: 'pointer',
                  maxWidth: '100px',
                  maxHeight: '100px',
                  objectFit: 'contain',
                  objectPosition: 'center',
                  flexShrink: 0,
                  overflow: 'hidden',
                }}
              />
            )}
            <UrlPreviewContent>
              <Text
                style={linkStyles}
                truncate
                as="a"
                href={url}
                target="_blank"
                rel="no-referrer"
                size="T200"
                priority="300"
              >
                {typeof prev['og:site_name'] === 'string' && `${prev['og:site_name']} | `}
                {tryDecodeURIComponent(url)}
              </Text>
              {usefulTitle && (
                <Text truncate priority="400">
                  <b>{prev['og:title']}</b>
                </Text>
              )}
              {description && (
                <Box direction="Column">
                  <Text size="T200" priority="300">
                    <UrlPreviewDescription
                      style={
                        isExpanded ? { WebkitLineClamp: 'unset', maxHeight: 'none' } : undefined
                      }
                    >
                      {description}
                    </UrlPreviewDescription>
                  </Text>
                  {isLongText && !isExpanded && (
                    <Text
                      as="span"
                      onClick={(e: React.MouseEvent) => {
                        e.preventDefault();
                        setIsExpanded(true);
                      }}
                      style={{
                        color: color.Primary.Main,
                        cursor: 'pointer',
                        marginTop: '4px',
                        fontSize: '0.8rem',
                        fontWeight: 600,
                      }}
                    >
                      Read more
                    </Text>
                  )}
                </Box>
              )}
              {videoUrl && (
                <iframe
                  srcDoc={iframeHtml}
                  title="Video player"
                  style={{
                    width: '100%',
                    aspectRatio: '16/9',
                    maxHeight: '400px',
                    border: 'none',
                    borderRadius: '4px',
                    marginTop: '4px',
                    backgroundColor: '#000',
                  }}
                  allow="fullscreen; encrypted-media; picture-in-picture"
                  allowFullScreen
                />
              )}
            </UrlPreviewContent>
          </>
        ),
      };
    };

    const previewContent =
      previewStatus.status === AsyncStatus.Success ? renderContent(previewStatus.data) : null;

    if (previewStatus.status === AsyncStatus.Success && !previewContent) return null;

    return (
      <>
        {imgViewer && (
          <Overlay open backdrop={<OverlayBackdrop />}>
            <OverlayCenter>
              <FocusTrap
                focusTrapOptions={{
                  initialFocus: false,
                  onDeactivate: () => setImgViewer(null),
                  clickOutsideDeactivates: true,
                  escapeDeactivates: stopPropagation,
                }}
              >
                <Modal
                  className={ModalWide}
                  size="500"
                  onContextMenu={(evt: any) => evt.stopPropagation()}
                >
                  <ImageViewer src={imgViewer} alt={url} requestClose={() => setImgViewer(null)} />
                </Modal>
              </FocusTrap>
            </OverlayCenter>
          </Overlay>
        )}
        {previewStatus.status === AsyncStatus.Success && previewContent?.withoutContainer ? (
          previewContent.node
        ) : (
          <UrlPreview {...props} ref={ref}>
            {previewStatus.status === AsyncStatus.Success ? (
              previewContent?.node
            ) : (
              <Box grow="Yes" alignItems="Center" justifyContent="Center">
                <Spinner variant="Secondary" size="400" />
              </Box>
            )}
          </UrlPreview>
        )}
      </>
    );
  }
);

export const UrlPreviewHolder = as<'div'>(({ children, ...props }, ref) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const backAnchorRef = useRef<HTMLDivElement>(null);
  const frontAnchorRef = useRef<HTMLDivElement>(null);
  const [backVisible, setBackVisible] = useState(true);
  const [frontVisible, setFrontVisible] = useState(true);

  const intersectionObserver = useIntersectionObserver(
    useCallback((entries) => {
      const backAnchor = backAnchorRef.current;
      const frontAnchor = frontAnchorRef.current;
      const backEntry = backAnchor && getIntersectionObserverEntry(backAnchor, entries);
      const frontEntry = frontAnchor && getIntersectionObserverEntry(frontAnchor, entries);
      if (backEntry) {
        setBackVisible(backEntry.isIntersecting);
      }
      if (frontEntry) {
        setFrontVisible(frontEntry.isIntersecting);
      }
    }, []),
    useCallback(
      () => ({
        root: scrollRef.current,
        rootMargin: '10px',
      }),
      []
    )
  );

  useEffect(() => {
    const backAnchor = backAnchorRef.current;
    const frontAnchor = frontAnchorRef.current;
    if (backAnchor) intersectionObserver?.observe(backAnchor);
    if (frontAnchor) intersectionObserver?.observe(frontAnchor);
    return () => {
      if (backAnchor) intersectionObserver?.unobserve(backAnchor);
      if (frontAnchor) intersectionObserver?.unobserve(frontAnchor);
    };
  }, [intersectionObserver]);

  const handleScrollBack = () => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const { offsetWidth, scrollLeft } = scroll;
    scroll.scrollTo({
      left: scrollLeft - offsetWidth / 1.3,
      behavior: 'smooth',
    });
  };
  const handleScrollFront = () => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const { offsetWidth, scrollLeft } = scroll;
    scroll.scrollTo({
      left: scrollLeft + offsetWidth / 1.3,
      behavior: 'smooth',
    });
  };

  return (
    <Box
      direction="Column"
      {...props}
      ref={ref}
      style={{ marginTop: config.space.S200, position: 'relative' }}
    >
      <Scroll ref={scrollRef} direction="Horizontal" size="0" visibility="Hover" hideTrack>
        <Box shrink="No" alignItems="Center">
          <div ref={backAnchorRef} />
          {!backVisible && (
            <>
              <div className={css.UrlPreviewHolderGradient({ position: 'Left' })} />
              <IconButton
                className={css.UrlPreviewHolderBtn({ position: 'Left' })}
                variant="Secondary"
                radii="Pill"
                size="300"
                outlined
                onClick={handleScrollBack}
              >
                <Icon size="300" src={Icons.ArrowLeft} />
              </IconButton>
            </>
          )}
          <Box alignItems="Inherit" gap="200">
            {children}

            {!frontVisible && (
              <>
                <div className={css.UrlPreviewHolderGradient({ position: 'Right' })} />
                <IconButton
                  className={css.UrlPreviewHolderBtn({ position: 'Right' })}
                  variant="Primary"
                  radii="Pill"
                  size="300"
                  outlined
                  onClick={handleScrollFront}
                >
                  <Icon size="300" src={Icons.ArrowRight} />
                </IconButton>
              </>
            )}
            <div ref={frontAnchorRef} />
          </Box>
        </Box>
      </Scroll>
    </Box>
  );
});
