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
import * as mediaCss from '../media/media.css';

const linkStyles = { color: color.Success.Main };

type TwitterProfile = {
  name?: string;
  screenName?: string;
  description?: string;
  avatarUrl?: string;
};

function isTemplatePlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || !trimmed.includes('{') || !trimmed.includes('}')) return false;

  const withoutTokens = trimmed
    .replace(/\{[^{}]+\}/g, '')
    .replace(/[\s.,!?()[\]{}\-_/\\|:;'"+=*`~]+/g, '');

  return withoutTokens.length === 0;
}

function getPreviewText(prev: IPreviewUrlResponse, keys: string[]): string {
  const found = keys
    .map((key) => prev[key])
    .find((value): value is string => {
      if (typeof value !== 'string') return false;
      const trimmed = value.trim();
      return Boolean(trimmed) && !isTemplatePlaceholder(trimmed);
    });

  return found?.trim() ?? '';
}

function isTwitterStatusPath(pathname: string): boolean {
  return /^\/(?:i\/web\/)?status\/\d+/i.test(pathname) || /^\/[^/]+\/status\/\d+/i.test(pathname);
}

function isTwitterHost(hostname: string): boolean {
  return (
    hostname === 'x.com' ||
    hostname === 'www.x.com' ||
    hostname === 'twitter.com' ||
    hostname === 'www.twitter.com'
  );
}

function getTwitterProfileHandle(url: string): string | null {
  try {
    const u = new URL(url);
    if (!isTwitterHost(u.hostname)) return null;

    const pathname = u.pathname.replace(/\/+$/, '');
    if (!pathname || pathname === '/' || isTwitterStatusPath(pathname)) return null;

    const firstSegment = pathname.split('/').filter(Boolean)[0];
    if (!firstSegment) return null;

    const cleaned = firstSegment.replace(/^@/, '');
    if (!/^[A-Za-z0-9_]{1,15}$/.test(cleaned)) return null;

    const reservedRoutes = new Set([
      'compose',
      'explore',
      'hashtag',
      'home',
      'i',
      'intent',
      'login',
      'messages',
      'notifications',
      'search',
      'settings',
      'share',
      'signup',
    ]);

    if (reservedRoutes.has(cleaned.toLowerCase())) return null;
    return cleaned;
  } catch {
    return null;
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null) return null;
  return value as Record<string, unknown>;
}

function getSafeText(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || isTemplatePlaceholder(trimmed)) return '';
  return trimmed;
}

function getHighResTwitterAvatarUrl(url: string): string {
  try {
    const parsedUrl = new URL(url);
    parsedUrl.pathname = parsedUrl.pathname
      .replace(/_normal(\.[^./]+)$/i, '_400x400$1')
      .replace(/_bigger(\.[^./]+)$/i, '_400x400$1');
    return parsedUrl.toString();
  } catch {
    return url
      .replace(/_normal(\.[^./?]+)(\?.*)?$/i, '_400x400$1$2')
      .replace(/_bigger(\.[^./?]+)(\?.*)?$/i, '_400x400$1$2');
  }
}

function parseFxTwitterProfile(payload: unknown, fallbackHandle: string): TwitterProfile | null {
  const root = asObject(payload);
  const user = root ? asObject(root.user) : null;
  if (!user) return null;

  const name = getSafeText(user.name);
  const screenName = getSafeText(user.screen_name) || fallbackHandle;
  const description = getSafeText(user.description);
  const avatarUrlRaw = getSafeText(user.avatar_url);
  const avatarUrl = avatarUrlRaw ? getHighResTwitterAvatarUrl(avatarUrlRaw) : '';

  if (!name && !description && !avatarUrl && !screenName) return null;

  return {
    name: name || undefined,
    screenName: screenName || undefined,
    description: description || undefined,
    avatarUrl: avatarUrl || undefined,
  };
}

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
    // Use fxTwitter only for status URLs; profile pages can return unresolved placeholders.
    if (isTwitterHost(u.hostname) && isTwitterStatusPath(u.pathname)) {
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
  if (isTemplatePlaceholder(trimmedTitle)) return false;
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
  profile,
  isProfileLink,
}: {
  url: string;
  prev: IPreviewUrlResponse;
  mx: any;
  useAuthentication: boolean;
  onImageClick: (src: string) => void;
  profile: TwitterProfile | null;
  isProfileLink: boolean;
}) {
  const ogImage = typeof prev['og:image'] === 'string' ? prev['og:image'].trim() : '';
  const videoUrl = prev['og:video'] || prev['og:video:url'];
  const videoType = prev['og:video:type'];
  const defaultTitle = getPreviewText(prev, ['og:title', 'twitter:title', 'title']);
  const profileName = profile?.name?.trim();
  const profileScreenName = profile?.screenName?.trim();
  let profileTitle = '';
  if (profileName && profileScreenName) {
    profileTitle = `${profileName} (@${profileScreenName})`;
  } else if (profileName) {
    profileTitle = profileName;
  } else if (profileScreenName) {
    profileTitle = `@${profileScreenName}`;
  }
  const previewTitle = profileTitle || defaultTitle;
  const description =
    profile?.description || getPreviewText(prev, ['og:description', 'twitter:description', 'description']);
  let fullImgUrl: string | null = null;
  if (profile?.avatarUrl) {
    fullImgUrl = profile.avatarUrl;
  } else if (ogImage) {
    fullImgUrl = mxcUrlToHttp(mx, ogImage, useAuthentication, undefined, undefined, undefined, false);
  }
  const imgSrc = useAuthenticatedImgSrc(fullImgUrl, useAuthentication, mx.getAccessToken());
  const usefulTitle = hasUsefulTitle(previewTitle, url);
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

  if (isProfileLink && !videoUrl) {
    return (
      <UrlPreviewContent>
        <Text
          style={linkStyles}
          truncate
          as="a"
          href={url}
          target="_blank"
          rel="noreferrer"
          size="T200"
          priority="300"
        >
          {prev['og:site_name'] || 'X'} | {tryDecodeURIComponent(url)}
        </Text>
        <Box alignItems="Start" gap="200" style={{ marginTop: config.space.S100 }}>
          {imgSrc && !imgErrored && (
            <AuthImg
              useAuthentication={useAuthentication}
              accessToken={mx.getAccessToken()}
              src={imgSrc}
              alt={previewTitle || 'X profile avatar'}
              onResolvedClick={onImageClick}
              onError={() => setImgErrored(true)}
              style={{
                width: '56px',
                height: '56px',
                borderRadius: '999px',
                objectFit: 'cover',
                objectPosition: 'center',
                flexShrink: 0,
                cursor: 'pointer',
              }}
            />
          )}
          <Box grow="Yes" direction="Column" style={{ minWidth: 0 }}>
            {usefulTitle && (
              <Text truncate priority="400">
                <b>{previewTitle}</b>
              </Text>
            )}
            {description && (
              <Text size="T200" priority="300">
                <UrlPreviewDescription>{description}</UrlPreviewDescription>
              </Text>
            )}
          </Box>
        </Box>
      </UrlPreviewContent>
    );
  }

  return (
    <UrlPreviewContent>
      <Text
        style={linkStyles}
        truncate
        as="a"
        href={url}
        target="_blank"
        rel="noreferrer"
        size="T200"
        priority="300"
      >
        {prev['og:site_name'] || 'X'} | {tryDecodeURIComponent(url)}
      </Text>
      {usefulTitle && (
        <Text truncate priority="400">
          <b>{previewTitle}</b>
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
          alt={previewTitle}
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
    const profileHandle = getTwitterProfileHandle(url);
    const [profile, setProfile] = useState<TwitterProfile | null>(null);
    const [imgViewer, setImgViewer] = useState<string | null>(null);
    const [isExpanded, setIsExpanded] = useState(false);
    const [previewStatus, loadPreview] = useAsyncCallback(
      useCallback(() => mx.getUrlPreview(getPreviewUrl(url), ts), [url, ts, mx])
    );

    useEffect(() => {
      loadPreview();
    }, [loadPreview]);

    useEffect(() => {
      if (!profileHandle) {
        setProfile(null);
        return undefined;
      }

      let disposed = false;

      fetch(`https://api.fxtwitter.com/${encodeURIComponent(profileHandle)}`)
        .then((response) => (response.ok ? response.json() : null))
        .then((data) => {
          if (disposed) return;
          setProfile(parseFxTwitterProfile(data, profileHandle));
        })
        .catch(() => {
          if (!disposed) setProfile(null);
        });

      return () => {
        disposed = true;
      };
    }, [profileHandle]);

    if (previewStatus.status === AsyncStatus.Error) return null;

    const renderContent = (prev: IPreviewUrlResponse): UrlPreviewRenderContent | null => {
      const ogImage = typeof prev['og:image'] === 'string' ? prev['og:image'].trim() : '';
      const hasImage = ogImage.length > 0;
      const imgUrl = hasImage
        ? mxcUrlToHttp(mx, ogImage, useAuthentication, 256, 256, 'scale', false)
        : null;
      const videoUrl = prev['og:video'] || prev['og:video:url'];
      const videoType = prev['og:video:type'];
      const description = getPreviewText(prev, [
        'og:description',
        'twitter:description',
        'description',
      ]);
      const previewTitle = getPreviewText(prev, ['og:title', 'twitter:title', 'title']);
      const usefulTitle = hasUsefulTitle(previewTitle, url);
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
        const hasProfileContent = Boolean(
          profile?.avatarUrl || profile?.description || profile?.name || profile?.screenName
        );
        if (!videoUrl && !hasImage && !description && !usefulTitle && !hasProfileContent) return null;
        return {
          withoutContainer: false,
          node: (
            <TwitterEmbed
              url={url}
              prev={prev}
              mx={mx}
              useAuthentication={useAuthentication}
              onImageClick={setImgViewer}
              profile={profile}
              isProfileLink={Boolean(profileHandle)}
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
                rel="noreferrer"
                size="T200"
                priority="300"
              >
                YouTube | {previewTitle || tryDecodeURIComponent(url)}
              </Text>
              {previewTitle && (
                <Text truncate priority="400">
                  <b>{previewTitle}</b>
                </Text>
              )}
              <iframe
                src={`https://www.youtube-nocookie.com/embed/${videoId}`}
                title={previewTitle || 'YouTube video'}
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
        const previewBaseWidth = 300;
        const resolvedWidth = imgWidth ?? previewBaseWidth;
        const resolvedHeight = imgHeight ?? previewBaseWidth;
        const scaledHeight = (previewBaseWidth / resolvedWidth) * resolvedHeight;
        const previewHeight = Math.max(48, scaledHeight);
        return {
          withoutContainer: true,
          node: (
            <Box
              shrink="No"
              style={{
                width: `${previewBaseWidth}px`,
                maxWidth: '100%',
                height: `${previewHeight}px`,
                maxHeight: '400px',
                borderRadius: '8px',
                overflow: 'hidden',
                lineHeight: 0,
              }}
            >
              <AuthImg
                useAuthentication={useAuthentication}
                accessToken={mx.getAccessToken()}
                src={fullImgOnlyUrl || imgUrl || undefined}
                alt={previewTitle || tryDecodeURIComponent(url)}
                title={previewTitle || tryDecodeURIComponent(url)}
                onResolvedClick={setImgViewer}
                className={mediaCss.Image}
                style={{
                  display: 'block',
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
                alt={previewTitle}
                title={previewTitle}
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
                rel="noreferrer"
                size="T200"
                priority="300"
              >
                {typeof prev['og:site_name'] === 'string' && `${prev['og:site_name']} | `}
                {tryDecodeURIComponent(url)}
              </Text>
              {usefulTitle && (
                <Text truncate priority="400">
                  <b>{previewTitle}</b>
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

type UrlPreviewHolderProps = React.ComponentProps<typeof Box> & {
  wrap?: boolean;
};

export const UrlPreviewHolder = as<'div', UrlPreviewHolderProps>(({ children, wrap, ...props }, ref) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const backAnchorRef = useRef<HTMLDivElement>(null);
  const frontAnchorRef = useRef<HTMLDivElement>(null);
  const [backVisible, setBackVisible] = useState(true);
  const [frontVisible, setFrontVisible] = useState(true);
  const syncScrollButtons = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll) {
      setBackVisible(true);
      setFrontVisible(true);
      return;
    }

    const maxScrollLeft = scroll.scrollWidth - scroll.clientWidth;
    if (maxScrollLeft <= 1) {
      setBackVisible(true);
      setFrontVisible(true);
      return;
    }

    setBackVisible(scroll.scrollLeft <= 1);
    setFrontVisible(scroll.scrollLeft >= maxScrollLeft - 1);
  }, []);

  const intersectionObserver = useIntersectionObserver(
    useCallback((entries) => {
      if (wrap) return;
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
    }, [wrap]),
    useCallback(
      () => ({
        root: wrap ? null : scrollRef.current,
        rootMargin: '10px',
      }),
      [wrap]
    )
  );

  useEffect(() => {
    if (wrap) return undefined;
    const backAnchor = backAnchorRef.current;
    const frontAnchor = frontAnchorRef.current;
    if (backAnchor) intersectionObserver?.observe(backAnchor);
    if (frontAnchor) intersectionObserver?.observe(frontAnchor);
    return () => {
      if (backAnchor) intersectionObserver?.unobserve(backAnchor);
      if (frontAnchor) intersectionObserver?.unobserve(frontAnchor);
    };
  }, [intersectionObserver, wrap]);

  useEffect(() => {
    if (wrap) {
      setBackVisible(true);
      setFrontVisible(true);
      return undefined;
    }

    syncScrollButtons();

    const scroll = scrollRef.current;
    if (!scroll) return undefined;

    scroll.addEventListener('scroll', syncScrollButtons, { passive: true });

    const resizeObserver = new ResizeObserver(() => {
      syncScrollButtons();
    });
    resizeObserver.observe(scroll);
    if (scroll.firstElementChild instanceof Element) {
      resizeObserver.observe(scroll.firstElementChild);
    }

    return () => {
      scroll.removeEventListener('scroll', syncScrollButtons);
      resizeObserver.disconnect();
    };
  }, [wrap, syncScrollButtons, children]);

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

  if (wrap) {
    return (
      <Box
        direction="Column"
        {...props}
        ref={ref}
        style={{ marginTop: config.space.S200, position: 'relative' }}
      >
        <Box
          alignItems="Inherit"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: config.space.S200,
          }}
        >
          {children}
        </Box>
      </Box>
    );
  }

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
