import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import classNames from 'classnames';
import {
  Box,
  Chip,
  Icon,
  IconButton,
  Icons,
  Scroll,
  Spinner,
  Text,
  as,
  color,
  config,
} from 'folds';
import { isAppMediaUrl, receivedImage } from '../../utils/media/receivedMedia';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useMediaClient } from '../../hooks/useMediaClient';
import { MediaClient } from '../../utils/media/mediaClient';
import {
  blobOfObjectUrl,
  imageDecodes,
  objectUrlAlive,
  useObjectUrl,
} from '../../utils/media/objectUrls';
import { diagnostics, mediaFailureCause } from '../../utils/diagnostics';
import { useAccount, useCommand, useSignIn } from '../../../backend/hooks';
import {
  cachedPreviewImage,
  cachedUrlPreview,
  dropPreviewImage,
  keepBounded,
  imageKey,
  keepPreviewImage,
  keepTwitter,
  loadUrlPreview,
  onPreviewImageDropped,
  previewOwner,
  twitterKey,
  twitterProfileCache,
  twitterStatusCache,
  type UrlPreviewResponse,
} from './previewCache';
import { UrlPreview, UrlPreviewContent, UrlPreviewDescription } from './UrlPreview';
import * as urlPreviewCss from './UrlPreview.css';
import { hiddenUrlKey, revealedUrlKey } from '../../state/hiddenMedia';
import { useMediaVisibility, useSetMediaHidden } from '../../state/hooks/hiddenMedia';
import { mediaHideActionTooltip } from '../../state/mediaVisibility';
import {
  getIntersectionObserverEntry,
  useIntersectionObserver,
} from '../../hooks/useIntersectionObserver';
import * as css from './UrlPreviewCard.css';
import { tryDecodeURIComponent } from '../../utils/dom';
import { onEnterOrSpace } from '../../utils/keyboard';
import { downloadMedia, mxcUrlToHttp, tokenForSameOrigin } from '../../utils/matrix';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { ImageViewer, ImageViewerGalleryItem } from '../image-viewer';
import { AttachmentViewerOverlay } from '../attachment-viewer';
import * as mediaCss from '../media/media.css';
import { loopsByRestart, notePause, notePlay, restartVideo } from '../../utils/media/videoLoop';
import { useSetting, useTimeZone } from '../../state/preferences';
import { timeDateAndTime } from '../../utils/time';
import {
  parsePreviewVideo,
  PREVIEW_VIDEO_FAILED,
  PreviewVideo,
  previewVideoDocument,
} from './previewVideoDocument';
import {
  fxTwitterApiUrl,
  getPreviewUrl,
  getTwitterProfileHandle,
  getTwitterStatusApiUrl,
  isTwitterUrl,
  onTweetMediaHost,
  sharedTwitterLookup,
  tweetMediaUrl,
} from './twitterUrl';

// Open Graph and other metadata returned by the homeserver for a URL.

const linkStyles = { color: color.Success.Main };

/** The words that unfold a long text, as a button for the keyboard and a screen reader too. */
const unfolds = (expanded: boolean, toggle: () => void) => ({
  role: 'button',
  tabIndex: 0,
  'aria-expanded': expanded,
  onClick: (evt: React.MouseEvent) => {
    evt.preventDefault();
    toggle();
  },
  onKeyDown: onEnterOrSpace(toggle),
});
// Stand-in for a Synapse preview response when none is available (e.g. an X/Twitter
// embed rendered purely from fxTwitter data). TwitterEmbed reads every `prev` field
// defensively, so an empty object simply means "no Synapse enrichment".
const EMPTY_PREVIEW: UrlPreviewResponse = {};
const imageButtonResetStyles: React.CSSProperties = {
  border: 'none',
  padding: 0,
  margin: 0,
  background: 'transparent',
  display: 'inline-flex',
  width: 'fit-content',
  maxWidth: '100%',
  cursor: 'pointer',
};

type TwitterProfile = {
  name?: string;
  screenName?: string;
  description?: string;
  avatarUrl?: string;
};

type TwitterAuthor = {
  name?: string;
  screenName?: string;
  avatarUrl?: string;
};

type TwitterVideo = {
  url: string;
  format?: string;
  type?: 'video' | 'gif';
  // The still image fxTwitter names for it, in the video's shape.
  thumbnailUrl?: string;
};

type TwitterTranslation = {
  text: string;
  sourceLang?: string;
  sourceLangName?: string;
  provider?: string;
};

type TwitterQuote = {
  text?: string;
  author?: TwitterAuthor;
  photoUrl?: string;
  // Individual photos for download (photoUrl may be an un-fetchable mosaic).
  photoUrls?: string[];
  video?: TwitterVideo;
  translation?: TwitterTranslation;
};

type TwitterStatus = {
  text?: string;
  replies?: number;
  retweets?: number;
  likes?: number;
  views?: number;
  photoUrl?: string;
  // Individual photos for download (photoUrl may be an un-fetchable mosaic).
  photoUrls?: string[];
  author?: TwitterAuthor;
  quote?: TwitterQuote;
  video?: TwitterVideo;
  translation?: TwitterTranslation;
  createdAt?: number;
};

type TwitterStatItem = {
  key: 'replies' | 'retweets' | 'likes' | 'views';
  emoji: string;
  value: number;
};

function isTemplatePlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || !trimmed.includes('{') || !trimmed.includes('}')) return false;

  const withoutTokens = trimmed
    .replace(/\{[^{}]+\}/g, '')
    .replace(/[\s.,!?()[\]{}\-_/\\|:;'"+=*`~]+/g, '');

  return withoutTokens.length === 0;
}

function getPreviewText(prev: UrlPreviewResponse, keys: string[]): string {
  const found = keys
    .map((key) => prev[key])
    .find((value): value is string => {
      if (typeof value !== 'string') return false;
      const trimmed = value.trim();
      return Boolean(trimmed) && !isTemplatePlaceholder(trimmed);
    });

  return found?.trim() ?? '';
}

function normalizeMultilinePreviewText(value: string): string {
  return value
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\\r\\n|\\n|\\r/g, '\n')
    .replace(/\r\n?/g, '\n');
}

function renderMultilinePreviewText(value: string): React.ReactNode {
  const lines = normalizeMultilinePreviewText(value).split('\n');
  if (lines.length <= 1) return lines[0] || '';

  const lineOccurrences = new Map<string, number>();
  let position = 0;

  return lines.reduce<React.ReactNode[]>((nodes, line) => {
    const occurrence = (lineOccurrences.get(line) ?? 0) + 1;
    lineOccurrences.set(line, occurrence);

    nodes.push(<React.Fragment key={`line-${line}-${occurrence}`}>{line}</React.Fragment>);
    position += 1;
    if (position < lines.length) {
      nodes.push(<br key={`line-break-${position}`} />);
    }
    return nodes;
  }, []);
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
  const avatarUrl = avatarUrlRaw ? tweetMediaUrl(getHighResTwitterAvatarUrl(avatarUrlRaw)) : '';

  if (!name && !description && !avatarUrl && !screenName) return null;

  return {
    name: name || undefined,
    screenName: screenName || undefined,
    description: description || undefined,
    avatarUrl: avatarUrl || undefined,
  };
}

// The UI language we want tweets translated into: the user's locale (primary subtag
// only, e.g. `pt` from `pt-BR`), falling back to English. fxTwitter translates a tweet
// when this differs from the tweet's own language and leaves it untouched otherwise.
function getPreviewTargetLang(): string {
  const lng = (navigator.language || 'en').toLowerCase();
  return lng.split('-')[0] || 'en';
}

// Capitalize a translation provider name for display (e.g. `grok` -> `Grok`).
function formatTranslationProvider(provider: string): string {
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

// The credit line shown atop a translation, e.g. "Translated from Japanese by Grok".
function buildTranslationLabel(translation: TwitterTranslation): string {
  let label = 'Translated';
  const fromLang = translation.sourceLangName || translation.sourceLang;
  if (fromLang) label += ` from ${fromLang}`;
  if (translation.provider) label += ` by ${formatTranslationProvider(translation.provider)}`;
  return label;
}

/**
 * How many times a card fetches again by itself an image whose bytes an
 * element could not show, before it gives the picture up.
 */
const PREVIEW_IMAGE_HEALS = 2;

/**
 * Hook to load an image via fetch with auth headers, returning an object URL
 * the card holds while it shows it (`null` while it loads, `false` once it
 * could not be fetched). For authenticated media endpoints, <img src> can't
 * send Bearer tokens, so we fetch manually.
 */
function useAuthenticatedImgSrc(
  httpUrl: string | null,
  useAuthentication: boolean,
  accessToken: string | null
): string | null | false {
  const mx = useMediaClient();
  const owner = previewOwner(useAccount(), useSignIn());
  const baseUrl = mx.getHomeserverUrl();
  // What can be shown without waiting: a plain URL, or an image already
  // fetched for this sign-in.
  const ready = (): Blob | string | null => {
    if (!httpUrl) return null;
    const mustFetch = isAppMediaUrl(httpUrl);
    const token = tokenForSameOrigin(httpUrl, baseUrl, accessToken);
    if (!mustFetch && (!useAuthentication || !token)) return httpUrl;
    return (
      cachedPreviewImage(imageKey(owner, httpUrl, useAuthentication ? token : undefined)) ?? null
    );
  };
  const [image, setImage] = useState<Blob | string | null>(ready);
  // The address whose picture could not be fetched, tries again included.
  const [failedFor, setFailedFor] = useState<string | null>(null);
  // Bytes an element could not show were dropped: fetched again, a few times.
  const [heals, setHeals] = useState(0);

  useEffect(() => {
    // A picture given up before is looked for afresh (revealed again, say).
    setFailedFor(null);
    if (!httpUrl) {
      // Gated again (Re-hide): the stale URL must not survive to be handed
      // to an <img> later.
      setImage(null);
      return undefined;
    }
    // Only homeserver media needs (or may see) the token. Third-party image
    // hosts (fxTwitter mosaics, remote og:image URLs) get the plain URL: a
    // bearer header there would leak the token and trips a CORS preflight the
    // host rejects, failing the request before the catch below could fall back.
    const token = tokenForSameOrigin(httpUrl, baseUrl, accessToken);
    const mustFetch = isAppMediaUrl(httpUrl);
    if (!mustFetch && (!useAuthentication || !token)) {
      setImage(httpUrl);
      return undefined;
    }
    const key = imageKey(owner, httpUrl, useAuthentication ? token : undefined);
    let stopped = false;
    let retry: number | undefined;
    const stopHearing = onPreviewImageDropped(key, () => {
      if (stopped) return;
      if (heals >= PREVIEW_IMAGE_HEALS) {
        setImage(null);
        setFailedFor(httpUrl);
        return;
      }
      setHeals((value) => value + 1);
    });
    const cached = cachedPreviewImage(key);
    if (cached) {
      setImage(cached);
      return () => {
        stopped = true;
        stopHearing();
      };
    }

    // A fetch that fails is tried twice more, a while apart; then the
    // picture is given up (`false`), and no place is kept for it. What was
    // shown meanwhile stays.
    const attempt = (left: number, delay: number) => {
      downloadMedia(httpUrl, useAuthentication ? token : undefined)
        .then((blob) => receivedImage(blob))
        .then(async (blob) => {
          // Bytes that are no picture are not kept or shown: tried again.
          if (blob.size > 0) await imageDecodes(blob);
          return blob;
        })
        .then((blob) => {
          if (blob.size === 0) return;
          diagnostics.mediaLoaded('preview');
          const kept = cachedPreviewImage(key) ?? blob;
          // Its sign-in ended meanwhile: the image is neither kept nor shown.
          if (!keepPreviewImage(key, kept)) return;
          if (!stopped) setImage(kept);
        })
        .catch((error) => {
          if (stopped) return;
          diagnostics.mediaFailed('preview', mediaFailureCause(error), 2 - left);
          if (!mustFetch) {
            setImage(httpUrl);
            return;
          }
          if (left > 0) {
            retry = window.setTimeout(() => attempt(left - 1, delay * 3), delay);
            return;
          }
          setImage(null);
          setFailedFor(httpUrl);
        });
    };
    attempt(2, 1000);

    return () => {
      stopped = true;
      stopHearing();
      window.clearTimeout(retry);
    };
    // `heals` only fetches again; its count is read when the next drop comes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [httpUrl, useAuthentication, accessToken, baseUrl, owner, heals]);

  const objectUrl = useObjectUrl(image instanceof Blob ? image : undefined);
  if (failedFor !== null && failedFor === httpUrl) return false;
  return image instanceof Blob ? objectUrl ?? null : image;
}

/**
 * An element could not show the preview image at `src`: if its bytes are a
 * kept image, they are dropped, and the cards showing it fetch it again.
 * Whether that happens (else the caller gives the picture up).
 */
const previewImageBroken = (src: string): boolean => {
  const blob = blobOfObjectUrl(src);
  diagnostics.imageBroken(
    'preview',
    src.startsWith('blob:') && !objectUrlAlive(src) ? 'revoked' : 'undecodable'
  );
  if (!blob) return false;
  dropPreviewImage(blob);
  return true;
};

/**
 * How large each preview image was drawn, by its address, for as long as
 * this tab runs: an image whose fetched copy was dropped keeps its place
 * while it is fetched again. Sizes only, so many are kept.
 */
const SHOWN_IMAGE_SIZE_LIMIT = 2000;
const shownImageSizes = new Map<string, { width: number; height: number }>();
const shownImageSize = (src: string) => shownImageSizes.get(src);
const keepShownImageSize = (src: string, box: { width: number; height: number }) =>
  keepBounded(
    shownImageSizes,
    src,
    { width: Math.round(box.width), height: Math.round(box.height) },
    SHOWN_IMAGE_SIZE_LIMIT
  );

/**
 * Img element that fetches authenticated media via Bearer token and displays as blob URL.
 * onResolvedClick receives the resolved (blob) URL instead of the original src.
 */
function AuthImg({
  src,
  alt,
  useAuthentication: useAuth,
  accessToken,
  onResolvedClick,
  place,
  ...imgProps
}: Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'onClick' | 'alt'> & {
  alt: string;
  /** The place kept for the image until it comes, where nothing else keeps one. */
  place?: { width: number; height: number };
  useAuthentication: boolean;
  accessToken: string | null;
  onResolvedClick?: (resolvedSrc: string, downloadUrls: string[]) => void;
}) {
  const blobSrc = useAuthenticatedImgSrc(src || null, useAuth, accessToken);
  const [errored, setErrored] = useState(false);
  /** The source whose bytes are in, so that the image has its own size. */
  const [loadedSrc, setLoadedSrc] = useState<string>();
  // Bytes fetched again after the last ones did not show get to try.
  useEffect(() => {
    setErrored(false);
  }, [blobSrc]);
  if (errored || blobSrc === false) return null;
  const kept = place && ((src ? shownImageSize(src) : undefined) ?? place);
  if (!blobSrc) {
    // An image shown before whose copy is being fetched again (its cached
    // copy made room for newer ones): its place is kept, so that nothing
    // around it moves when it comes.
    const shown = (src ? shownImageSize(src) : undefined) ?? place;
    if (!shown) return null;
    return (
      <span
        aria-hidden
        className={imgProps.className}
        style={{
          ...imgProps.style,
          display: 'inline-block',
          width: `${shown.width}px`,
          height: `${shown.height}px`,
        }}
      />
    );
  }
  const imageNode = (
    <img
      {...imgProps}
      style={{
        ...imgProps.style,
        ...(kept && loadedSrc !== blobSrc
          ? { width: `${kept.width}px`, height: `${kept.height}px` }
          : {}),
      }}
      src={blobSrc}
      alt={alt}
      onError={() => {
        previewImageBroken(blobSrc);
        setErrored(true);
      }}
      onLoad={(evt) => {
        imgProps.onLoad?.(evt);
        const image = evt.currentTarget;
        // Its place is given up at once, to be measured by its own size.
        if (kept) flushSync(() => setLoadedSrc(blobSrc));
        const box = image.getBoundingClientRect();
        if (src && box.width > 0 && box.height > 0) keepShownImageSize(src, box);
      }}
    />
  );

  if (!onResolvedClick) return imageNode;

  return (
    <button
      type="button"
      onClick={() => onResolvedClick(blobSrc, src ? [src] : [])}
      style={imageButtonResetStyles}
      aria-label={alt}
    >
      {imageNode}
    </button>
  );
}

// The embed player ignores `t=` — it only accepts `start=<whole seconds>` — so the
// shared link's timestamp (`t=90`, `t=1m30s`, legacy `#t=`, `start=`) must be parsed
// and converted before being passed to the iframe.
function getYouTubeStartSeconds(url: string): number | null {
  let raw = '';
  try {
    const u = new URL(url);
    raw =
      u.searchParams.get('t') ||
      u.searchParams.get('start') ||
      u.searchParams.get('time_continue') ||
      u.hash.match(/^#t=([^&]+)/)?.[1] ||
      '';
  } catch {
    return null;
  }
  if (!raw) return null;
  const match = raw.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/i);
  if (!match || (!match[1] && !match[2] && !match[3])) return null;
  const seconds = Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
  return seconds > 0 ? seconds : null;
}

/**
 * A player takes the whole width a card can have, whatever else the card
 * holds: its still image comes later, and would widen the card and make the
 * player, and with it the message, higher.
 */
const PLAYER_WIDTH: React.CSSProperties = { width: '400px', maxWidth: '100%' };

/**
 * Click-to-play facade for YouTube links: shows a lightweight thumbnail + play
 * button until clicked, avoiding mounting a full YouTube player iframe (tens
 * of MB per card) for every scrolled YouTube link in a timeline.
 */
function YouTubeFacade({
  videoId,
  startSeconds,
  title,
  thumbnailUrl,
  useAuthentication,
  accessToken,
}: {
  videoId: string;
  startSeconds: number | null;
  title: string;
  thumbnailUrl: string | null;
  useAuthentication: boolean;
  accessToken: string | null;
}) {
  const [activated, setActivated] = useState(false);

  if (activated) {
    const params = new URLSearchParams({ autoplay: '1' });
    if (startSeconds !== null) params.set('start', String(startSeconds));
    return (
      <iframe
        src={`https://www.youtube-nocookie.com/embed/${videoId}?${params.toString()}`}
        title={title}
        // YouTube's player refuses to start (error 153) without the page's
        // origin as its referrer, which a Dirac server's page withholds from
        // every other request (Referrer-Policy: same-origin): it gets the
        // origin alone, as the desktop window and the web app give it.
        referrerPolicy="strict-origin-when-cross-origin"
        loading="lazy"
        style={{
          ...PLAYER_WIDTH,
          aspectRatio: '16/9',
          border: 'none',
          borderRadius: '4px',
          marginTop: '4px',
        }}
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; fullscreen; gyroscope; picture-in-picture"
        allowFullScreen
      />
    );
  }

  const thumbSrc = thumbnailUrl || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  return (
    <button
      type="button"
      onClick={() => setActivated(true)}
      aria-label={`Play ${title}`}
      style={{
        position: 'relative',
        display: 'block',
        ...PLAYER_WIDTH,
        aspectRatio: '16/9',
        padding: 0,
        marginTop: '4px',
        border: 'none',
        borderRadius: '4px',
        overflow: 'hidden',
        backgroundColor: '#000',
        cursor: 'pointer',
      }}
    >
      {thumbnailUrl ? (
        <AuthImg
          src={thumbSrc}
          alt={title}
          useAuthentication={useAuthentication}
          accessToken={accessToken}
          loading="lazy"
          style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
        />
      ) : (
        <img
          src={thumbSrc}
          alt={title}
          loading="lazy"
          style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
        />
      )}
      <span
        aria-hidden
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'rgba(0, 0, 0, 0.25)',
        }}
      >
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '56px',
            height: '40px',
            borderRadius: '10px',
            backgroundColor: 'rgba(20, 20, 20, 0.85)',
            color: '#fff',
          }}
        >
          <Icon size="400" src={Icons.Play} filled />
        </span>
      </span>
    </button>
  );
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

/** How wide and high the picture beside a page's words is at most. */
const BESIDE_IMAGE_PX = 100;

/** The place that picture takes, as far as the preview tells its size. */
const besidePlace = (prev: UrlPreviewResponse): { width: number; height: number } => {
  const width = toPositiveNumber(prev['og:image:width']);
  const height = toPositiveNumber(prev['og:image:height']);
  if (!width || !height) return { width: BESIDE_IMAGE_PX, height: BESIDE_IMAGE_PX };
  const scale = Math.min(1, BESIDE_IMAGE_PX / width, BESIDE_IMAGE_PX / height);
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
};

function toNonNegativeNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

// Pick the best single image for a tweet's media. For multi-photo tweets fxTwitter
// exposes a single "mosaic" image that collages every photo together — prefer it so
// we show the whole set instead of just the first photo. It's only present for 2+
// photos, so single-photo tweets fall back to the lone photo. Prefer webp (smaller)
// and fall back to jpeg.
function getFxTwitterPhotoUrl(media: Record<string, unknown> | null): string {
  if (!media) return '';
  const photos = Array.isArray(media.photos) ? media.photos : [];
  const firstPhoto = photos
    .map((item) => asObject(item))
    .find((item): item is Record<string, unknown> => item !== null);
  const firstPhotoUrl = firstPhoto ? getSafeText(firstPhoto.url) : '';
  const mosaic = asObject(media.mosaic);
  const mosaicFormats = mosaic ? asObject(mosaic.formats) : null;
  const mosaicUrl = mosaicFormats
    ? getSafeText(mosaicFormats.webp) || getSafeText(mosaicFormats.jpeg)
    : '';
  // The mosaic where there is one, else the first photo.
  return tweetMediaUrl(mosaicUrl) || tweetMediaUrl(firstPhotoUrl);
}

// Every individual photo URL of a tweet (each on pbs.twimg.com — CORS-fetchable,
// unlike the mosaic collage). Used for downloads, where we save each photo so a
// multi-photo tweet yields every picture rather than the un-fetchable mosaic.
function getFxTwitterPhotoUrls(media: Record<string, unknown> | null): string[] {
  if (!media) return [];
  const photos = Array.isArray(media.photos) ? media.photos : [];
  return photos
    .map((item) => {
      const obj = asObject(item);
      return obj ? tweetMediaUrl(getSafeText(obj.url)) : '';
    })
    .filter((u): u is string => u.length > 0);
}

function parseFxTwitterAuthor(tweet: Record<string, unknown>): TwitterAuthor | undefined {
  const author = asObject(tweet.author);
  const name = author ? getSafeText(author.name) : '';
  const screenName = author ? getSafeText(author.screen_name) : '';
  const avatarRaw = author ? getSafeText(author.avatar_url) : '';
  const avatarUrl = avatarRaw ? tweetMediaUrl(getHighResTwitterAvatarUrl(avatarRaw)) : '';
  if (!name && !screenName && !avatarUrl) return undefined;
  return {
    name: name || undefined,
    screenName: screenName || undefined,
    avatarUrl: avatarUrl || undefined,
  };
}

// A tweet's playable video: a real posted video/gif (media.videos[0]), falling back
// to an embedded external video (media.external) when there's no native one.
function parseFxTwitterVideo(media: Record<string, unknown> | null): TwitterVideo | undefined {
  if (!media) return undefined;
  const videos = Array.isArray(media.videos) ? media.videos : [];
  const firstVideo = videos
    .map((item) => asObject(item))
    .find((item): item is Record<string, unknown> => item !== null);
  const videoUrl = firstVideo ? getSafeText(firstVideo.url) : '';
  const videoFormat = firstVideo ? getSafeText(firstVideo.format) : '';
  const videoTypeRaw = firstVideo ? getSafeText(firstVideo.type).toLowerCase() : '';
  const videoType =
    videoTypeRaw === 'video' || videoTypeRaw === 'gif'
      ? (videoTypeRaw as 'video' | 'gif')
      : undefined;
  const external = asObject(media.external);
  const externalType = external ? getSafeText(external.type).toLowerCase() : '';
  const externalVideoUrl = external ? getSafeText(external.url) : '';
  const fallbackVideoUrl = !videoUrl && externalType === 'video' ? externalVideoUrl : '';
  const resolvedUrl = tweetMediaUrl(videoUrl || fallbackVideoUrl);
  if (!resolvedUrl) return undefined;
  // Only a posted video's: it comes from where the post's pictures come from.
  const thumbnailUrl = videoUrl ? tweetMediaUrl(getSafeText(firstVideo?.thumbnail_url)) : '';
  return {
    url: resolvedUrl,
    format: videoFormat || undefined,
    type: videoType,
    thumbnailUrl: thumbnailUrl || undefined,
  };
}

// fxTwitter only includes a `translation` object when a target language was requested
// and it actually translated the tweet. We additionally drop no-op results — same
// source/target language, or a translation identical to the original — so a card never
// shows a redundant "translated" block for a tweet already in the user's language.
function parseFxTwitterTranslation(
  tweet: Record<string, unknown>,
  originalText: string
): TwitterTranslation | undefined {
  const translation = asObject(tweet.translation);
  if (!translation) return undefined;

  const text = getSafeText(translation.text);
  if (!text) return undefined;

  const sourceLang = getSafeText(translation.source_lang);
  const targetLang = getSafeText(translation.target_lang);
  if (sourceLang && targetLang && sourceLang.toLowerCase() === targetLang.toLowerCase()) {
    return undefined;
  }

  const normalizedText = normalizeMultilinePreviewText(text).trim();
  if (!normalizedText || normalizedText === originalText) return undefined;

  return {
    text: normalizedText,
    sourceLang: sourceLang || undefined,
    sourceLangName: getSafeText(translation.source_lang_en) || undefined,
    provider: getSafeText(translation.provider) || undefined,
  };
}

function parseFxTwitterQuote(tweet: Record<string, unknown>): TwitterQuote | undefined {
  const quoteTweet = asObject(tweet.quote);
  if (!quoteTweet) return undefined;
  const text = getSafeText(quoteTweet.text);
  const normalizedText = text ? normalizeMultilinePreviewText(text).trim() : '';
  const author = parseFxTwitterAuthor(quoteTweet);
  const media = asObject(quoteTweet.media);
  const photoUrl = getFxTwitterPhotoUrl(media);
  const photoUrls = getFxTwitterPhotoUrls(media);
  const video = parseFxTwitterVideo(media);
  // A quoted tweet is itself a full tweet object, so it carries its own translation.
  const translation = parseFxTwitterTranslation(quoteTweet, normalizedText);
  if (!normalizedText && !photoUrl && !video) return undefined;
  return {
    text: normalizedText || undefined,
    author,
    photoUrl: photoUrl || undefined,
    photoUrls: photoUrls.length > 0 ? photoUrls : undefined,
    video,
    translation,
  };
}

// The tweet's post time, in epoch ms. Prefer the numeric `created_timestamp` (seconds)
// and fall back to parsing the human `created_at` string.
function parseFxTwitterCreatedAt(tweet: Record<string, unknown>): number | undefined {
  const seconds = toPositiveNumber(tweet.created_timestamp);
  if (seconds !== null) return seconds * 1000;
  const raw = getSafeText(tweet.created_at);
  if (raw) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Whether a post has anything a card shows: else the homeserver's preview stands in. */
function statusShowable(status: TwitterStatus | null): boolean {
  return Boolean(status && (status.text || status.video?.url || status.photoUrl || status.quote));
}

/** Whether a profile has anything a card shows. */
function profileShowable(profile: TwitterProfile | null): boolean {
  return Boolean(
    profile && (profile.avatarUrl || profile.description || profile.name || profile.screenName)
  );
}

function parseFxTwitterStatus(payload: unknown): TwitterStatus | null {
  const root = asObject(payload);
  const tweet = root ? asObject(root.tweet) : null;
  if (!tweet) return null;

  const text = getSafeText(tweet.text);
  const normalizedText = text ? normalizeMultilinePreviewText(text).trim() : '';
  const replies = toNonNegativeNumber(tweet.replies);
  const retweets = toNonNegativeNumber(tweet.retweets);
  const likes = toNonNegativeNumber(tweet.likes);
  const views = toNonNegativeNumber(tweet.views);
  const media = asObject(tweet.media);
  const photoUrl = getFxTwitterPhotoUrl(media);
  const photoUrls = getFxTwitterPhotoUrls(media);
  const video = parseFxTwitterVideo(media);
  const author = parseFxTwitterAuthor(tweet);
  const quote = parseFxTwitterQuote(tweet);
  const translation = parseFxTwitterTranslation(tweet, normalizedText);
  const createdAt = parseFxTwitterCreatedAt(tweet);

  const status: TwitterStatus = {};
  if (normalizedText) status.text = normalizedText;
  if (replies !== null) status.replies = replies;
  if (retweets !== null) status.retweets = retweets;
  if (likes !== null) status.likes = likes;
  if (views !== null) status.views = views;
  if (photoUrl) status.photoUrl = photoUrl;
  if (photoUrls.length > 0) status.photoUrls = photoUrls;
  if (author) status.author = author;
  if (quote) status.quote = quote;
  if (video) status.video = video;
  if (translation) status.translation = translation;
  if (createdAt !== undefined) status.createdAt = createdAt;

  return statusShowable(status) ? status : null;
}

function getTwitterStatItems(status: TwitterStatus | null): TwitterStatItem[] {
  if (!status) return [];

  const items: Array<TwitterStatItem | null> = [
    status.replies !== undefined ? { key: 'replies', emoji: '💬', value: status.replies } : null,
    status.retweets !== undefined ? { key: 'retweets', emoji: '🔁', value: status.retweets } : null,
    status.likes !== undefined ? { key: 'likes', emoji: '❤️', value: status.likes } : null,
    status.views !== undefined ? { key: 'views', emoji: '👁️', value: status.views } : null,
  ];

  return items.filter((item): item is TwitterStatItem => item !== null);
}

function formatCompactCount(value: number): string {
  return new Intl.NumberFormat(undefined, {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(value);
}

/** Pictures the page fetched, as the data: URLs the players are given. */
const posterDataUrls = new WeakMap<Blob, string>();
/** The same, of pictures fetched by their address (the service worker signs them in). */
const POSTER_LIMIT = 40;
const fetchedPosters = new Map<string, string>();

const readDataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

/**
 * The still image a player shows before its video plays, from `src`:
 * `undefined` while it is fetched, `null` when there is none. A picture of
 * the homeserver (`fromHomeserver`) is fetched by the page, signed in as
 * any of its media, and handed over as a data: URL: the player's opaque
 * origin could not fetch it. One elsewhere on the web the player fetches
 * itself, as it does its video.
 */
function usePreviewPoster(
  src: string | null,
  fromHomeserver: boolean,
  useAuthentication: boolean,
  accessToken: string | null
): string | null | undefined {
  const shown = useAuthenticatedImgSrc(src, useAuthentication, accessToken);
  const blob = typeof shown === 'string' ? blobOfObjectUrl(shown) : undefined;
  // An address the page itself fetches (on the web, its service worker adds
  // the sign-in).
  const address =
    fromHomeserver && typeof shown === 'string' && !blob && !shown.startsWith('blob:')
      ? shown
      : undefined;
  const [read, setRead] = useState<{ from: Blob | string; url: string | null } | null>(null);
  useEffect(() => {
    let job: Promise<string> | undefined;
    let from: Blob | string | undefined;
    if (blob && !posterDataUrls.has(blob)) {
      from = blob;
      job = readDataUrl(blob).then((url) => {
        posterDataUrls.set(blob, url);
        return url;
      });
    } else if (address && !fetchedPosters.has(address)) {
      from = address;
      job = downloadMedia(address)
        .then((fetched) => receivedImage(fetched))
        .then(readDataUrl)
        .then((url) => {
          keepBounded(fetchedPosters, address, url, POSTER_LIMIT);
          return url;
        });
    }
    if (!job || from === undefined) return undefined;
    const source = from;
    let stopped = false;
    job
      .then((url) => {
        if (!stopped) setRead({ from: source, url });
      })
      .catch(() => {
        if (!stopped) setRead({ from: source, url: null });
      });
    return () => {
      stopped = true;
    };
  }, [blob, address]);
  if (!src || shown === false) return null;
  if (shown === null) return undefined;
  const from = blob ?? address;
  if (!from) return shown.startsWith('blob:') ? null : shown;
  const known = blob ? posterDataUrls.get(blob) : fetchedPosters.get(from as string);
  if (known) return known;
  return read?.from === from ? read.url : undefined;
}

/** Where a player's still image comes from. */
type PosterSource = { url: string; fromHomeserver: boolean };

/**
 * The homeserver's copy of a page's picture (`og:image`, an mxc URI), at a
 * size for a player's still image; it keeps the picture's shape.
 */
const previewPosterUrl = (
  mx: MediaClient,
  ogImage: string,
  useAuthentication: boolean
): PosterSource | null => {
  const url = mxcUrlToHttp(mx, ogImage, useAuthentication, 1280, 1280, 'scale', false);
  return url ? { url, fromHomeserver: true } : null;
};

/** A still image on the web, which the player fetches itself. */
const webPoster = (url: string | undefined): PosterSource | null =>
  url ? { url, fromHomeserver: false } : null;

// How long a player waits for its still image before it shows without one.
const POSTER_PATIENCE_MS = 3000;

const previewVideoFrameStyle = (maxHeight: number): React.CSSProperties => ({
  ...PLAYER_WIDTH,
  aspectRatio: '16/9',
  maxHeight: `${maxHeight}px`,
  border: 'none',
  borderRadius: '4px',
  marginTop: '4px',
  backgroundColor: '#000',
});

/**
 * A referrer-free player with an opaque origin, showing `posterSrc` before
 * its video plays (the video's own first frame is not drawn by every
 * engine: Android's WebView leaves the player black). The player's document
 * is made once, with the still image it has by then, and kept: a picture
 * that comes later would load the player afresh, under a video being
 * watched.
 */
function PreviewVideoFrame({
  video,
  posterSrc,
  useAuthentication,
  accessToken,
  onFailed,
  maxHeight = 400,
}: {
  video: PreviewVideo;
  posterSrc: PosterSource | null;
  useAuthentication: boolean;
  accessToken: string | null;
  // The video could not be fetched or played: the card shows its picture
  // in place of a player that would never start.
  onFailed: () => void;
  maxHeight?: number;
}) {
  const poster = usePreviewPoster(
    posterSrc?.url ?? null,
    posterSrc?.fromHomeserver ?? false,
    useAuthentication,
    accessToken
  );
  const videoKey = `${video.playback} ${video.type} ${video.url}`;
  // A video elsewhere on the web than X's own hosts (or this page's server)
  // is at a host the linked page chose, which would see every reader who
  // only scrolls past it: nothing asks it before the reader presses play.
  const pressFirst =
    video.playback === 'controls' && !isAppMediaUrl(video.url) && !onTweetMediaHost(video.url);
  const [pressedFor, setPressedFor] = useState<string | null>(null);
  const pressed = pressedFor === videoKey;
  const [kept, setKept] = useState<{ key: string; poster: string | null } | null>(null);
  let chosen: { key: string; poster: string | null } | null = null;
  if (kept?.key === videoKey) chosen = kept;
  else if (poster !== undefined) chosen = { key: videoKey, poster };
  useEffect(() => {
    if (kept?.key === videoKey) return undefined;
    if (poster !== undefined) {
      setKept({ key: videoKey, poster });
      return undefined;
    }
    const wait = window.setTimeout(
      () => setKept({ key: videoKey, poster: null }),
      POSTER_PATIENCE_MS
    );
    return () => window.clearTimeout(wait);
  }, [kept, videoKey, poster]);
  const player = useMemo(
    () => (chosen ? previewVideoDocument(video, chosen.poster, pressFirst && pressed) : null),
    // The document follows the video and the still image it was made with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [videoKey, chosen?.poster, pressFirst && pressed]
  );
  const frameRef = useRef<HTMLIFrameElement>(null);
  const failedRef = useRef(onFailed);
  failedRef.current = onFailed;
  // The sandboxed player says when its video cannot be played.
  useEffect(() => {
    const heard = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      if (event.data === PREVIEW_VIDEO_FAILED) failedRef.current();
    };
    window.addEventListener('message', heard);
    return () => window.removeEventListener('message', heard);
  }, []);
  // A video from the page's own origin (a tweet's on a page of a Dirac
  // server, which fetches it for the page) or a blob of the page, which the
  // sandboxed player's opaque origin may not ask: the page plays it itself,
  // as the player would. Every other video plays in the player.
  if (chosen && isAppMediaUrl(video.url)) {
    const autoplay = video.playback !== 'controls';
    const restart = video.playback === 'restart';
    return (
      // eslint-disable-next-line jsx-a11y/media-has-caption
      <video
        src={video.url}
        poster={chosen.poster ?? undefined}
        controls={!autoplay}
        autoPlay={autoplay}
        muted={autoplay}
        loop={autoplay && !restart}
        playsInline
        onPause={restart ? (e) => notePause(e.currentTarget) : undefined}
        onPlay={restart ? (e) => notePlay(e.currentTarget) : undefined}
        onEnded={restart ? (e) => restartVideo(e.currentTarget) : undefined}
        onError={() => failedRef.current()}
        style={previewVideoFrameStyle(maxHeight)}
      />
    );
  }
  if (pressFirst && !pressed) {
    // Only a picture the page fetched itself (the homeserver's copy, as a
    // data: URL) or one on X's own hosts: never one the linked page chose.
    const still =
      poster && (poster.startsWith('data:') || onTweetMediaHost(poster)) ? poster : null;
    return (
      <button
        type="button"
        aria-label="Play video"
        onClick={() => setPressedFor(videoKey)}
        style={{
          ...previewVideoFrameStyle(maxHeight),
          position: 'relative',
          display: 'block',
          padding: 0,
          overflow: 'hidden',
          cursor: 'pointer',
        }}
      >
        {still && (
          <img
            src={still}
            alt=""
            style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
          />
        )}
        <span
          aria-hidden
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(0, 0, 0, 0.25)',
          }}
        >
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '56px',
              height: '40px',
              borderRadius: '10px',
              backgroundColor: 'rgba(20, 20, 20, 0.85)',
              color: '#fff',
            }}
          >
            <Icon size="400" src={Icons.Play} filled />
          </span>
        </span>
      </button>
    );
  }
  // The player's place, black as the player is, while its picture comes.
  if (!player) return <div aria-hidden style={previewVideoFrameStyle(maxHeight)} />;
  return (
    <iframe
      ref={frameRef}
      sandbox={player.sandbox}
      allow={player.allow}
      allowFullScreen
      srcDoc={player.srcDoc}
      title="Video player"
      style={previewVideoFrameStyle(maxHeight)}
    />
  );
}

/**
 * The videos of a card that could not be played, by their address, and how
 * to add one: a card shows its picture in place of a player that would
 * never start.
 */
function useFailedVideos(): [ReadonlySet<string>, (url: string) => void] {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const fail = useCallback(
    (url: string) => setFailed((known) => (known.has(url) ? known : new Set(known).add(url))),
    []
  );
  return [failed, fail];
}

function getTwitterVideoPlayback(isGif: boolean) {
  if (!isGif) return 'controls';
  return loopsByRestart() ? 'restart' : 'loop';
}

// True while the card's media slots are gated by the viewer's per-user media
// filter rather than (only) by media auto-load being off. Read by the slot
// chips so they say "Filtered" instead of "View"; provided by the card so the
// embed renderers need not thread it through.
const MediaGateFilteredContext = createContext(false);

const FILTERED_MEDIA_TITLE = 'Hidden by your media filter for this sender — click to load';

// In-card chip shown in place of a single media element (image, video, embed)
// when media auto-load is off or the sender's media is filtered. The preview's
// text always renders; only the media slots gate, and revealing any one of
// them loads all media in the card (session only for auto-load; remembered
// for the filter, like any other filter reveal).
function MediaAutoLoadGate({ video, onReveal }: { video?: boolean; onReveal: () => void }) {
  const filtered = useContext(MediaGateFilteredContext);
  const noun = video ? 'video' : 'image';
  let icon = video ? Icons.Play : Icons.Photo;
  if (filtered) icon = Icons.EyeBlind;
  return (
    <Box alignItems="Start" shrink="No" style={{ marginTop: '4px' }}>
      <Chip
        variant="Secondary"
        radii="Pill"
        outlined
        onClick={onReveal}
        before={<Icon size="100" src={icon} />}
        title={
          filtered ? FILTERED_MEDIA_TITLE : `Media auto-load is off — click to load this ${noun}`
        }
      >
        <Text size="B300">{filtered ? 'Filtered' : `View ${noun}`}</Text>
      </Chip>
    </Box>
  );
}

function TwitterEmbed({
  url,
  prev,
  mx,
  useAuthentication,
  onImageClick,
  profile,
  isProfileLink,
  status,
  mediaGated,
  onRevealMedia,
}: {
  url: string;
  prev: UrlPreviewResponse;
  mx: MediaClient;
  useAuthentication: boolean;
  onImageClick: (src: string, downloadUrls?: string[]) => void;
  profile: TwitterProfile | null;
  isProfileLink: boolean;
  status: TwitterStatus | null;
  mediaGated: boolean;
  onRevealMedia: () => void;
}) {
  const [dateFormatString] = useSetting('dateFormat');
  const [hour24Clock] = useSetting('clock24');
  const timeZone = useTimeZone();
  const ogImage = typeof prev['og:image'] === 'string' ? prev['og:image'].trim() : '';
  const ogVideoUrl =
    (typeof prev['og:video'] === 'string' && prev['og:video'].trim()) ||
    (typeof prev['og:video:url'] === 'string' && prev['og:video:url'].trim()) ||
    '';
  // The post's own video, fresh from fxTwitter, before what a homeserver's
  // older preview of the page named.
  const postVideoUrl = status?.video?.url || '';
  const videoUrl = postVideoUrl || ogVideoUrl;
  // fxTwitter's videos are MP4 where it does not say; what a homeserver's
  // preview names is a video only where it says so or its name does.
  const videoType = postVideoUrl ? status?.video?.format || 'video/mp4' : prev['og:video:type'];
  const [failedVideos, failVideo] = useFailedVideos();
  const parsedVideo = parsePreviewVideo(
    videoUrl,
    videoType,
    getTwitterVideoPlayback(Boolean(postVideoUrl) && status?.video?.type === 'gif')
  );
  const videoDocument = parsedVideo && !failedVideos.has(parsedVideo.url) ? parsedVideo : null;
  // Its still image: the one fxTwitter names for the post's video, else the
  // homeserver's copy of the page's picture, which belongs to the page's.
  let videoPosterSrc: PosterSource | null = null;
  if (postVideoUrl) {
    videoPosterSrc = webPoster(status?.video?.thumbnailUrl);
  } else if (ogVideoUrl && ogImage) {
    videoPosterSrc = previewPosterUrl(mx, ogImage, useAuthentication);
  }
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
  const description = normalizeMultilinePreviewText(
    profile?.description ||
      status?.text ||
      getPreviewText(prev, ['og:description', 'twitter:description', 'description'])
  ).trim();
  const statusStatItems = !isProfileLink ? getTwitterStatItems(status) : [];
  // Resolve the large preview image. In the normal path we have structured fxTwitter
  // data and prefer genuine posted media (status.photoUrl) — a text-only tweet has
  // neither a photo nor an og:image, so it correctly shows no image. In the Synapse
  // fallback we have no structured data: og:image is whatever fxTwitter chose as the
  // link preview (the real photo for media tweets, the author avatar for text-only
  // ones). We can't tell which from the re-hosted mxc URL, so we show it like any
  // other link preview — keeping real photos is worth the occasional avatar in this
  // already-degraded path.
  let fullImgUrl: string | null = null;
  if (profile?.avatarUrl) {
    fullImgUrl = profile.avatarUrl;
  } else if (status?.photoUrl) {
    fullImgUrl = status.photoUrl;
  } else if (ogImage) {
    fullImgUrl = mxcUrlToHttp(
      mx,
      ogImage,
      useAuthentication,
      undefined,
      undefined,
      undefined,
      false
    );
  }
  // While media is gated, don't hand the URL to the auth-src hook — for
  // re-hosted mxc images it downloads the blob eagerly.
  const imgSrc = useAuthenticatedImgSrc(
    mediaGated ? null : fullImgUrl,
    useAuthentication,
    mx.getAccessToken()
  );
  const usefulTitle = hasUsefulTitle(previewTitle, url);
  // Why the image is not drawn: its bytes are fetched again, or it is given up.
  const [imgErrored, setImgErrored] = useState<false | 'healing' | 'gone'>(false);
  // A load failure belongs to one src; a fresh src (after a media re-gate and
  // reveal) gets to try again.
  useEffect(() => {
    setImgErrored(false);
  }, [imgSrc]);
  const [isExpanded, setIsExpanded] = useState(false);
  const [isOriginalExpanded, setIsOriginalExpanded] = useState(false);
  const [isTranslationExpanded, setIsTranslationExpanded] = useState(false);
  const initialDescriptionLineClamp = isProfileLink ? 6 : 8;
  const descriptionLineCount = description ? description.split('\n').length : 0;
  const isLongDescription =
    !isProfileLink &&
    (description.length > 280 || descriptionLineCount > initialDescriptionLineClamp);

  // When fxTwitter returns a translation we show it in its own card and demote the
  // original to a short, expandable snippet — the translation becomes the primary text.
  const translation = isProfileLink ? undefined : status?.translation;
  const ORIGINAL_COLLAPSED_LEN = 280;
  const isOriginalLong = Boolean(translation) && description.length > ORIGINAL_COLLAPSED_LEN;
  const originalDisplayText =
    translation && isOriginalLong && !isOriginalExpanded
      ? `${description.slice(0, ORIGINAL_COLLAPSED_LEN).trimEnd()}…`
      : description;
  const translationLineCount = translation ? translation.text.split('\n').length : 0;
  const isLongTranslation = translation
    ? translation.text.length > 280 || translationLineCount > initialDescriptionLineClamp
    : false;
  const translationLabel = translation ? buildTranslationLabel(translation) : '';

  useEffect(() => {
    setIsExpanded(false);
    setIsOriginalExpanded(false);
    setIsTranslationExpanded(false);
  }, [description, isProfileLink, url, translation?.text]);

  let mediaNode: React.ReactNode = null;
  if (mediaGated && (videoDocument || fullImgUrl)) {
    mediaNode = <MediaAutoLoadGate video={Boolean(videoDocument)} onReveal={onRevealMedia} />;
  } else if (videoDocument) {
    mediaNode = (
      <PreviewVideoFrame
        video={videoDocument}
        posterSrc={videoPosterSrc}
        useAuthentication={useAuthentication}
        accessToken={mx.getAccessToken()}
        onFailed={() => failVideo(videoDocument.url)}
      />
    );
  } else if (imgSrc && !imgErrored) {
    mediaNode = (
      <button
        type="button"
        onClick={() => onImageClick(imgSrc, status?.photoUrls ?? (fullImgUrl ? [fullImgUrl] : []))}
        style={imageButtonResetStyles}
        aria-label={previewTitle || 'Open image preview'}
      >
        <img
          src={imgSrc}
          alt={previewTitle || 'Image preview'}
          onError={() => setImgErrored(previewImageBroken(imgSrc) ? 'healing' : 'gone')}
          onLoad={(evt) => {
            const box = evt.currentTarget.getBoundingClientRect();
            if (fullImgUrl && box.width > 0 && box.height > 0) keepShownImageSize(fullImgUrl, box);
          }}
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
      </button>
    );
  } else if (
    fullImgUrl &&
    imgErrored !== 'gone' &&
    imgSrc !== false &&
    shownImageSize(fullImgUrl)
  ) {
    // Shown before, its copy being fetched again: its place is kept.
    const shown = shownImageSize(fullImgUrl);
    mediaNode = (
      <span
        aria-hidden
        style={{
          display: 'block',
          marginTop: '4px',
          width: `${shown?.width}px`,
          height: `${shown?.height}px`,
        }}
      />
    );
  }

  if (isProfileLink && !videoDocument) {
    const descriptionNode = description ? (
      <Box direction="Column">
        <Text size="T200" priority="300">
          <UrlPreviewDescription
            style={
              isExpanded
                ? { WebkitLineClamp: 'unset', maxHeight: 'none' }
                : { WebkitLineClamp: initialDescriptionLineClamp }
            }
          >
            {renderMultilinePreviewText(description)}
          </UrlPreviewDescription>
        </Text>
      </Box>
    ) : null;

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
          {mediaGated && fullImgUrl && <MediaAutoLoadGate onReveal={onRevealMedia} />}
          {!mediaGated && imgSrc && !imgErrored && (
            <AuthImg
              useAuthentication={useAuthentication}
              accessToken={mx.getAccessToken()}
              src={imgSrc}
              alt={previewTitle || 'X profile avatar'}
              onResolvedClick={onImageClick}
              onError={() => setImgErrored('gone')}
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
            {descriptionNode}
          </Box>
        </Box>
      </UrlPreviewContent>
    );
  }

  const descriptionNode = description ? (
    <Box direction="Column">
      <Text size="T200" priority="300">
        <UrlPreviewDescription
          style={
            isExpanded
              ? { WebkitLineClamp: 'unset', maxHeight: 'none' }
              : { WebkitLineClamp: initialDescriptionLineClamp }
          }
        >
          {renderMultilinePreviewText(description)}
        </UrlPreviewDescription>
      </Text>
      {isLongDescription && (
        <Text
          as="span"
          {...unfolds(isExpanded, () => setIsExpanded((expanded) => !expanded))}
          style={{
            color: color.Primary.Main,
            cursor: 'pointer',
            marginTop: '4px',
            fontSize: '0.8rem',
            fontWeight: 600,
          }}
        >
          {isExpanded ? 'Read less' : 'Read more'}
        </Text>
      )}
    </Box>
  ) : null;

  // Translated tweets: the original text is shown as a short, expandable snippet, and
  // the translation lives in its own bordered card below it (header line crediting the
  // source language and provider). Mirrors how fxTwitter's own embeds present both.
  const originalNode = description ? (
    <Box direction="Column">
      <Text size="T200" priority="300">
        <UrlPreviewDescription style={{ WebkitLineClamp: 'unset', maxHeight: 'none' }}>
          {renderMultilinePreviewText(originalDisplayText)}
        </UrlPreviewDescription>
      </Text>
      {isOriginalLong && (
        <Text
          as="span"
          {...unfolds(isOriginalExpanded, () => setIsOriginalExpanded((expanded) => !expanded))}
          style={{
            color: color.Primary.Main,
            cursor: 'pointer',
            marginTop: '4px',
            fontSize: '0.8rem',
            fontWeight: 600,
          }}
        >
          {isOriginalExpanded ? 'Read less' : 'Read more'}
        </Text>
      )}
    </Box>
  ) : null;
  const translationNode = translation ? (
    <Box
      direction="Column"
      gap="100"
      style={{
        marginTop: '4px',
        padding: config.space.S200,
        border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
        borderRadius: config.radii.R400,
        minWidth: 0,
      }}
    >
      <Text as="span" size="T200" priority="300" style={{ opacity: 0.6 }}>
        {translationLabel}
      </Text>
      <Text size="T200" priority="300">
        <UrlPreviewDescription
          style={
            isTranslationExpanded
              ? { WebkitLineClamp: 'unset', maxHeight: 'none' }
              : { WebkitLineClamp: initialDescriptionLineClamp }
          }
        >
          {renderMultilinePreviewText(translation.text)}
        </UrlPreviewDescription>
      </Text>
      {isLongTranslation && (
        <Text
          as="span"
          {...unfolds(isTranslationExpanded, () =>
            setIsTranslationExpanded((expanded) => !expanded)
          )}
          style={{
            color: color.Primary.Main,
            cursor: 'pointer',
            fontSize: '0.8rem',
            fontWeight: 600,
          }}
        >
          {isTranslationExpanded ? 'Read less' : 'Read more'}
        </Text>
      )}
    </Box>
  ) : null;
  const bodyNode = translation ? (
    <>
      {originalNode}
      {translationNode}
    </>
  ) : (
    descriptionNode
  );
  // Engagement counts and the post time share one compact "meta" row below the tweet.
  // The timestamp is dimmed and trails the stats so it stays unobtrusive.
  const tweetTimestamp = isProfileLink ? undefined : status?.createdAt;
  // The post time in the date and time formats chosen in Settings > Appearance.
  const formattedTimestamp = tweetTimestamp
    ? timeDateAndTime(tweetTimestamp, dateFormatString, hour24Clock, timeZone)
    : '';
  const statsNode =
    statusStatItems.length > 0 || formattedTimestamp ? (
      <Box alignItems="Center" gap="200" style={{ flexWrap: 'wrap' }}>
        {statusStatItems.map((item) => (
          <Text key={item.key} as="span" size="T200" priority="300">
            {item.emoji} {formatCompactCount(item.value)}
          </Text>
        ))}
        {statusStatItems.length > 0 && formattedTimestamp && (
          <Text as="span" size="T200" priority="300" style={{ opacity: 0.6 }}>
            ·
          </Text>
        )}
        {formattedTimestamp && (
          <Text as="span" size="T200" priority="300" style={{ opacity: 0.6 }}>
            {formattedTimestamp}
          </Text>
        )}
      </Box>
    ) : null;

  // Author identity for status tweets: a small avatar + name/handle byline, shown
  // above the tweet text. This is deliberately distinct from the large posted-media
  // slot so the author's profile picture never reads as the image the tweet posted.
  const author = isProfileLink ? undefined : status?.author;
  const authorName = author?.name?.trim();
  const authorScreenName = author?.screenName?.trim();
  const authorNode =
    authorName || authorScreenName ? (
      <Box alignItems="Center" gap="200" style={{ minWidth: 0 }}>
        {/* Byline avatars are decorative — while media is gated they are simply
            omitted (no placeholder); revealing any View chip brings them back. */}
        {!mediaGated && author?.avatarUrl && (
          <AuthImg
            useAuthentication={useAuthentication}
            accessToken={mx.getAccessToken()}
            src={author.avatarUrl}
            alt={authorName || authorScreenName || 'X author'}
            style={{
              width: '24px',
              height: '24px',
              borderRadius: '999px',
              objectFit: 'cover',
              objectPosition: 'center',
              flexShrink: 0,
            }}
          />
        )}
        <Text truncate size="T200" priority="400" style={{ minWidth: 0 }}>
          {authorName ? <b>{authorName}</b> : null}
          {authorName && authorScreenName ? ' ' : null}
          {authorScreenName ? <span style={{ opacity: 0.6 }}>@{authorScreenName}</span> : null}
        </Text>
      </Box>
    ) : null;

  // Quoted tweet: a tweet that quote-tweets another renders the quoted post as a
  // nested, bordered card below the main text — its author byline, text and any
  // image, mirroring how X displays a quote.
  const quote = isProfileLink ? undefined : status?.quote;
  const parsedQuoteVideo = parsePreviewVideo(
    quote?.video?.url,
    quote?.video?.format || (quote?.video?.url ? 'video/mp4' : undefined),
    getTwitterVideoPlayback(quote?.video?.type === 'gif')
  );
  const quoteVideo =
    parsedQuoteVideo && !failedVideos.has(parsedQuoteVideo.url) ? parsedQuoteVideo : null;
  const quoteAuthorName = quote?.author?.name?.trim();
  const quoteAuthorScreenName = quote?.author?.screenName?.trim();
  const quoteText = quote?.text?.trim();
  const quoteTranslation = quote?.translation;
  const quoteTranslationLabel = quoteTranslation ? buildTranslationLabel(quoteTranslation) : '';
  const quoteNode = quote ? (
    <Box
      direction="Column"
      gap="100"
      style={{
        marginTop: '4px',
        padding: config.space.S200,
        border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
        borderRadius: config.radii.R400,
        minWidth: 0,
      }}
    >
      {(quoteAuthorName || quoteAuthorScreenName) && (
        <Box alignItems="Center" gap="200" style={{ minWidth: 0 }}>
          {!mediaGated && quote.author?.avatarUrl && (
            <AuthImg
              useAuthentication={useAuthentication}
              accessToken={mx.getAccessToken()}
              src={quote.author.avatarUrl}
              alt={quoteAuthorName || quoteAuthorScreenName || 'X author'}
              style={{
                width: '20px',
                height: '20px',
                borderRadius: '999px',
                objectFit: 'cover',
                objectPosition: 'center',
                flexShrink: 0,
              }}
            />
          )}
          <Text truncate size="T200" priority="400" style={{ minWidth: 0 }}>
            {quoteAuthorName ? <b>{quoteAuthorName}</b> : null}
            {quoteAuthorName && quoteAuthorScreenName ? ' ' : null}
            {quoteAuthorScreenName ? (
              <span style={{ opacity: 0.6 }}>@{quoteAuthorScreenName}</span>
            ) : null}
          </Text>
        </Box>
      )}
      {quoteText && (
        <Text size="T200" priority="300">
          <UrlPreviewDescription style={{ WebkitLineClamp: 4 }}>
            {renderMultilinePreviewText(quoteText)}
          </UrlPreviewDescription>
        </Text>
      )}
      {quoteTranslation && (
        <Box direction="Column" gap="100">
          <Text as="span" size="T200" priority="300" style={{ opacity: 0.6 }}>
            {quoteTranslationLabel}
          </Text>
          <Text size="T200" priority="300">
            <UrlPreviewDescription style={{ WebkitLineClamp: 4 }}>
              {renderMultilinePreviewText(quoteTranslation.text)}
            </UrlPreviewDescription>
          </Text>
        </Box>
      )}
      {mediaGated && (quoteVideo || quote.photoUrl) && (
        <MediaAutoLoadGate video={Boolean(quoteVideo)} onReveal={onRevealMedia} />
      )}
      {!mediaGated && quoteVideo && (
        <PreviewVideoFrame
          video={quoteVideo}
          posterSrc={webPoster(quote.video?.thumbnailUrl)}
          useAuthentication={useAuthentication}
          accessToken={mx.getAccessToken()}
          maxHeight={300}
          onFailed={() => failVideo(quoteVideo.url)}
        />
      )}
      {!mediaGated && !quoteVideo && quote.photoUrl && (
        <AuthImg
          useAuthentication={useAuthentication}
          accessToken={mx.getAccessToken()}
          src={quote.photoUrl}
          alt={quoteText || 'Quoted tweet image'}
          onResolvedClick={(resolvedSrc, originals) =>
            onImageClick(resolvedSrc, quote.photoUrls ?? originals)
          }
          style={{
            maxWidth: '100%',
            maxHeight: '300px',
            borderRadius: '4px',
            objectFit: 'contain',
            objectPosition: 'left top',
            width: 'auto',
            height: 'auto',
            cursor: 'pointer',
          }}
        />
      )}
    </Box>
  ) : null;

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
      {authorNode ||
        (usefulTitle && (
          <Text truncate priority="400">
            <b>{previewTitle}</b>
          </Text>
        ))}
      {bodyNode}
      {statsNode}
      {mediaNode}
      {quoteNode}
    </UrlPreviewContent>
  );
}

type UrlPreviewRenderContent = {
  withoutContainer: boolean;
  node: React.ReactNode;
};

type UrlPreviewResolvedImage = {
  downloadUrls?: string[];
  src: string;
  alt: string;
  ownedSrc: boolean;
};

type UrlPreviewImageResolver = () => Promise<UrlPreviewResolvedImage | null>;

type UrlPreviewGalleryContextValue = {
  registerResolver: (previewUrl: string, resolver?: UrlPreviewImageResolver) => void;
  openImage: (
    previewUrl: string,
    src: string,
    alt: string,
    ownedSrc: boolean,
    downloadUrls?: string[]
  ) => void;
};

const UrlPreviewGalleryContext = React.createContext<UrlPreviewGalleryContextValue | null>(null);

type UrlPreviewGalleryViewerState = {
  previewUrl: string;
  src: string;
  alt: string;
  ownedSrc: boolean;
  downloadUrls?: string[];
  prevUrl?: string;
  nextUrl?: string;
  navigating: boolean;
};

export const UrlPreviewCard = as<
  'div',
  {
    url: string;
    ts: number;
    senderId?: string;
    mediaAutoLoad?: boolean;
    /** The link sits inside a spoiler span in the message text. */
    markedAsSpoiler?: boolean;
    spoilerReason?: string;
  }
>(({ url, ts, senderId, mediaAutoLoad, markedAsSpoiler, spoilerReason, ...props }, ref) => {
  const mx = useMediaClient();
  const command = useCommand();
  const owner = previewOwner(useAccount(), useSignIn());
  const useAuthentication = useMediaAuthentication();
  const gallery = useContext(UrlPreviewGalleryContext);
  // fxTwitter is asked from the page itself, or by a page of a Dirac server
  // (and a browser tab of the desktop app) through its server, with the
  // same answer.
  const profileHandle = getTwitterProfileHandle(url);
  const twitterStatusApiUrl = getTwitterStatusApiUrl(url, getPreviewTargetLang());
  const profileKey = profileHandle ? twitterKey(owner, profileHandle) : '';
  const statusKey = twitterStatusApiUrl ? twitterKey(owner, twitterStatusApiUrl) : '';
  const [profile, setProfile] = useState<TwitterProfile | null>(() =>
    profileKey ? (twitterProfileCache.get(profileKey) as TwitterProfile | null) ?? null : null
  );
  const [status, setStatus] = useState<TwitterStatus | null>(() =>
    statusKey ? (twitterStatusCache.get(statusKey) as TwitterStatus | null) ?? null : null
  );
  const [profileSettled, setProfileSettled] = useState(
    () => !profileKey || twitterProfileCache.has(profileKey)
  );
  const [statusSettled, setStatusSettled] = useState(
    () => !statusKey || twitterStatusCache.has(statusKey)
  );
  const [localImgViewer, setLocalImgViewer] = useState<{
    src: string;
    alt: string;
    downloadUrls?: string[];
  } | null>(null);
  // The videos of this card that could not be played: the card shows its
  // picture in place of each.
  const [failedVideos, failVideo] = useFailedVideos();
  const [isExpanded, setIsExpanded] = useState(false);
  // Rule-based hiding resolves like attachments (state/mediaVisibility.ts),
  // keyed by the URL so it follows the link everywhere, but the two rules
  // gate different things:
  //  - a spoilered link: the whole card, text included, behind a
  //    click-to-reveal gate with nothing fetched — the link itself is what
  //    the poster hid;
  //  - a filtered sender: only the media slots, exactly like the auto-load
  //    gate. Their text is not hidden anywhere else, and the preview text is
  //    what lets you judge the blurred media before revealing it.
  // Either reveal is remembered (`revealed:` key) and undone by the Re-hide
  // button next to the ×. The × itself always collapses the card (the
  // `url:` key): that is the manual whole-card hide, independent of the
  // rules, so the raw key membership is used rather than the resolved reason.
  const collapseKey = hiddenUrlKey(url);
  const setMediaHidden = useSetMediaHidden();
  const visibility = useMediaVisibility({
    hideKey: collapseKey,
    revealKey: revealedUrlKey(url),
    senderId,
    markedAsSpoiler,
    spoilerReason,
  });
  const collapsed = visibility.localHidden;
  const spoilerGated = visibility.reason === 'spoiler' && visibility.blurred;
  const filterMediaGated = visibility.reason === 'filtered' && visibility.blurred;
  const rehideLabel = visibility.hideAction === 'rehide' ? visibility.hideLabel : undefined;
  const rehideTitle = mediaHideActionTooltip(visibility.hideAction, visibility.reason);
  // Media auto-load off (global setting or per-room switch): preview *text*
  // still loads — the metadata fetches (Synapse preview JSON, fxTwitter API)
  // are cheap text requests and users still want to read/judge the preview.
  // Only the media inside the card gates: each image/video/embed slot renders
  // a compact "View" chip instead, and revealing any one loads all media in
  // the card (session only). Direct image links are the exception — the image
  // IS the whole preview, so they whole-gate behind a chip with no fetch at
  // all. Only an explicit `false` gates, so call sites that don't thread the
  // setting keep the old behavior.
  const [viewRevealed, setViewRevealed] = useState(false);
  const autoLoadGated = mediaAutoLoad === false && !viewRevealed;
  // Media slots gate for either reason; one click on any slot clears both.
  // A spoilered card gates them too: the whole card is blurred and inert,
  // but a blur is only a CSS filter, so nothing may load or play beneath it.
  const mediaGated = autoLoadGated || filterMediaGated || spoilerGated;
  const revealFilter = visibility.reveal;
  const revealMedia = useCallback(() => {
    setViewRevealed(true);
    if (filterMediaGated) revealFilter();
  }, [filterMediaGated, revealFilter]);
  const collapse = useCallback(
    () => setMediaHidden({ type: 'HIDE', key: collapseKey }),
    [setMediaHidden, collapseKey]
  );
  const expand = useCallback(
    () => setMediaHidden({ type: 'SHOW', key: collapseKey }),
    [setMediaHidden, collapseKey]
  );
  // Direct image links collapse to a compact restore chip rather than a URL bar.
  const isImageLink = useMemo(() => /\.(png|jpe?g|gif|webp|svg|avif|bmp)(\?|$)/i.test(url), [url]);
  const [loadStatus, loadPreview] = useAsyncCallback(
    useCallback(
      () => loadUrlPreview(command, owner, getPreviewUrl(url), ts),
      [url, ts, command, owner]
    )
  );
  // A preview that already came is shown in the first render, as it will be
  // once the (cached) lookup answers.
  const cachedPreview = cachedUrlPreview(owner, getPreviewUrl(url), ts);
  const previewStatus = useMemo<typeof loadStatus>(
    () =>
      cachedPreview &&
      (loadStatus.status === AsyncStatus.Idle || loadStatus.status === AsyncStatus.Loading)
        ? { status: AsyncStatus.Success, data: cachedPreview }
        : loadStatus,
    [cachedPreview, loadStatus]
  );
  // Direct image links whole-gate: there is no text to show, so skip even the
  // metadata fetch until the chip is clicked. All other links fetch metadata
  // normally and gate only their media slots.
  const autoLoadFetchGated = mediaGated && isImageLink;

  // fxTwitter is the primary source for X/Twitter links. The homeserver's preview
  // (`loadUrlPreview`) is only a fallback — used for non-Twitter URLs, or when the
  // fxTwitter fetch finishes without usable data. This avoids the redundant
  // homeserver round-trip for every X link and keeps the embed working even when
  // the homeserver's link previewer can't reach the network.
  const isTwitter = isTwitterUrl(url);
  const twitterSettled = profileSettled && statusSettled;
  const twitterHasData = profileShowable(profile) || statusShowable(status);
  const needsSynapsePreview = !isTwitter || (twitterSettled && !twitterHasData);

  useEffect(() => {
    // Skip the preview fetch entirely while collapsed, gated by the
    // per-user filter, or whole-gated (direct image link with auto-load
    // off) — nothing to render; the gate reveal triggers the fetch via
    // this effect's deps.
    if (collapsed || spoilerGated || autoLoadFetchGated) return;
    // Failures land in previewStatus; nothing else consumes the rejection.
    if (needsSynapsePreview) loadPreview().catch(() => undefined);
  }, [collapsed, spoilerGated, autoLoadFetchGated, needsSynapsePreview, loadPreview]);

  useEffect(() => {
    // Nothing is asked behind the card's whole View gate (a link that looks
    // like a picture, with media held back): revealing it asks.
    if (collapsed || spoilerGated || autoLoadFetchGated) return undefined;
    if (!profileHandle) {
      setProfile(null);
      setProfileSettled(true);
      return undefined;
    }
    if (twitterProfileCache.has(profileKey)) {
      setProfile((twitterProfileCache.get(profileKey) as TwitterProfile | null) ?? null);
      setProfileSettled(true);
      return undefined;
    }

    let disposed = false;
    setProfile(null);
    setProfileSettled(false);

    const lookup = sharedTwitterLookup(
      profileKey,
      fxTwitterApiUrl(`/${encodeURIComponent(profileHandle)}`)
    );
    lookup.answer
      .then((data) => {
        const parsed = parseFxTwitterProfile(data, profileHandle);
        keepTwitter(twitterProfileCache, profileKey, parsed);
        if (disposed) return;
        setProfile(parsed);
        setProfileSettled(true);
      })
      .catch(() => {
        if (disposed) return;
        setProfile(null);
        setProfileSettled(true);
      });

    return () => {
      disposed = true;
      lookup.release();
    };
  }, [collapsed, spoilerGated, autoLoadFetchGated, profileHandle, profileKey]);

  useEffect(() => {
    // Nothing is asked behind the card's whole View gate (a link that looks
    // like a picture, with media held back): revealing it asks.
    if (collapsed || spoilerGated || autoLoadFetchGated) return undefined;
    if (!twitterStatusApiUrl) {
      setStatus(null);
      setStatusSettled(true);
      return undefined;
    }
    if (twitterStatusCache.has(statusKey)) {
      setStatus((twitterStatusCache.get(statusKey) as TwitterStatus | null) ?? null);
      setStatusSettled(true);
      return undefined;
    }

    let disposed = false;
    setStatus(null);
    setStatusSettled(false);

    const lookup = sharedTwitterLookup(statusKey, twitterStatusApiUrl);
    lookup.answer
      .then((data) => {
        const parsed = parseFxTwitterStatus(data);
        keepTwitter(twitterStatusCache, statusKey, parsed);
        if (disposed) return;
        setStatus(parsed);
        setStatusSettled(true);
      })
      .catch(() => {
        if (disposed) return;
        setStatus(null);
        setStatusSettled(true);
      });

    return () => {
      disposed = true;
      lookup.release();
    };
  }, [collapsed, spoilerGated, autoLoadFetchGated, twitterStatusApiUrl, statusKey]);

  const getGalleryImageInfo = useCallback(
    (prev: UrlPreviewResponse): { src: string; alt: string } | null => {
      const ogImage = typeof prev['og:image'] === 'string' ? prev['og:image'].trim() : '';
      const defaultTitle = getPreviewText(prev, ['og:title', 'twitter:title', 'title']);
      const previewTitle = defaultTitle || tryDecodeURIComponent(url);

      if (isTwitterUrl(url) && profile?.avatarUrl) {
        return {
          src: profile.avatarUrl,
          alt: previewTitle,
        };
      }

      if (!ogImage) return null;

      const fullImageUrl = mxcUrlToHttp(
        mx,
        ogImage,
        useAuthentication,
        undefined,
        undefined,
        undefined,
        false
      );

      if (!fullImageUrl) return null;
      return {
        src: fullImageUrl,
        alt: previewTitle,
      };
    },
    [mx, useAuthentication, url, profile?.avatarUrl]
  );

  const galleryImageInfo = useMemo(
    () =>
      previewStatus.status === AsyncStatus.Success ? getGalleryImageInfo(previewStatus.data) : null,
    [previewStatus, getGalleryImageInfo]
  );

  const resolveGalleryImage = useCallback<UrlPreviewImageResolver>(async () => {
    if (!galleryImageInfo) return null;
    const mustFetch = isAppMediaUrl(galleryImageInfo.src);
    if (useAuthentication || mustFetch) {
      try {
        const blob = await downloadMedia(galleryImageInfo.src, mx.getAccessToken());
        return {
          src: URL.createObjectURL(await receivedImage(blob)),
          downloadUrls: [galleryImageInfo.src],
          alt: galleryImageInfo.alt,
          ownedSrc: true,
        };
      } catch {
        if (mustFetch) return null;
        return {
          src: galleryImageInfo.src,
          alt: galleryImageInfo.alt,
          ownedSrc: false,
        };
      }
    }

    return {
      src: galleryImageInfo.src,
      alt: galleryImageInfo.alt,
      ownedSrc: false,
    };
  }, [galleryImageInfo, mx, useAuthentication]);

  // A gated card (spoiler / filter, including after Re-hide) stays out of the
  // gallery, or arrow-navigating from a neighboring preview would show it.
  const galleryNavigable = !!galleryImageInfo && !mediaGated && !collapsed;
  useEffect(() => {
    if (!gallery) return undefined;
    gallery.registerResolver(url, galleryNavigable ? resolveGalleryImage : undefined);
    return () => {
      gallery.registerResolver(url, undefined);
    };
  }, [gallery, url, galleryNavigable, resolveGalleryImage]);

  const openPreviewImage = useCallback(
    (src: string, downloadUrls?: string[], altOverride?: string) => {
      const alt = altOverride ?? galleryImageInfo?.alt ?? tryDecodeURIComponent(url);
      if (gallery) {
        gallery.openImage(url, src, alt, false, downloadUrls);
        return;
      }
      setLocalImgViewer({ src, alt, downloadUrls });
    },
    [gallery, galleryImageInfo?.alt, url]
  );

  const renderContent = (prev: UrlPreviewResponse): UrlPreviewRenderContent | null => {
    const ogImage = typeof prev['og:image'] === 'string' ? prev['og:image'].trim() : '';
    const hasImage = ogImage.length > 0;
    const imgUrl = hasImage
      ? mxcUrlToHttp(mx, ogImage, useAuthentication, 256, 256, 'scale', false)
      : null;
    const parsedVideo = parsePreviewVideo(
      prev['og:video'] || prev['og:video:url'],
      prev['og:video:type']
    );
    const videoDocument = parsedVideo && !failedVideos.has(parsedVideo.url) ? parsedVideo : null;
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
      !videoDocument &&
      !description &&
      !usefulTitle &&
      ((typeof imgType === 'string' && imgType.startsWith('image/')) ||
        /\.(png|jpe?g|gif|webp|svg|avif|bmp)(\?|$)/i.test(url));

    // Twitter/X embed
    if (isTwitterUrl(url)) {
      const hasProfileContent = profileShowable(profile);
      const hasStatusContent = statusShowable(status);
      if (
        !videoDocument &&
        !hasStatusContent &&
        !hasImage &&
        !description &&
        !usefulTitle &&
        !hasProfileContent
      )
        return null;
      return {
        withoutContainer: false,
        node: (
          <TwitterEmbed
            url={url}
            prev={prev}
            mx={mx}
            useAuthentication={useAuthentication}
            onImageClick={openPreviewImage}
            profile={profile}
            isProfileLink={Boolean(profileHandle)}
            status={status}
            mediaGated={mediaGated}
            onRevealMedia={revealMedia}
          />
        ),
      };
    }

    // YouTube embed
    // YouTube's player is a frame of YouTube's (www.youtube-nocookie.com),
    // made only when its play button is pressed, on every page alike: the
    // desktop window, the web app and the browser tabs of the desktop app
    // and of a Dirac server.
    const ytMatch = url.match(
      /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)([\w-]+)/
    );
    if (ytMatch) {
      const videoId = ytMatch[1];
      const startSeconds = getYouTubeStartSeconds(url);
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
            {mediaGated ? (
              <MediaAutoLoadGate video onReveal={revealMedia} />
            ) : (
              <YouTubeFacade
                key={videoId}
                videoId={videoId}
                startSeconds={startSeconds}
                title={previewTitle || 'YouTube video'}
                thumbnailUrl={
                  hasImage
                    ? mxcUrlToHttp(mx, ogImage, useAuthentication, 640, 360, 'scale', false)
                    : null
                }
                useAuthentication={useAuthentication}
                accessToken={mx.getAccessToken()}
              />
            )}
          </UrlPreviewContent>
        ),
      };
    }

    if (isImageOnly) {
      if (mediaGated) {
        // The whole preview is one image — show the URL plus a View chip in a
        // regular card instead of fetching it.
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
                {tryDecodeURIComponent(url)}
              </Text>
              <MediaAutoLoadGate onReveal={revealMedia} />
            </UrlPreviewContent>
          ),
        };
      }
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
              onResolvedClick={openPreviewImage}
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

    if (!hasImage && !videoDocument && !description && !usefulTitle) return null;

    const isLongText = description.length > 150;

    return {
      withoutContainer: false,
      node: (
        <>
          {mediaGated && imgUrl && !videoDocument && <MediaAutoLoadGate onReveal={revealMedia} />}
          {!mediaGated && imgUrl && !videoDocument && (
            <AuthImg
              useAuthentication={useAuthentication}
              accessToken={mx.getAccessToken()}
              src={imgUrl}
              alt={previewTitle}
              title={previewTitle}
              onResolvedClick={openPreviewImage}
              place={besidePlace(prev)}
              style={{
                cursor: 'pointer',
                maxWidth: `${BESIDE_IMAGE_PX}px`,
                maxHeight: `${BESIDE_IMAGE_PX}px`,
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
                    style={isExpanded ? { WebkitLineClamp: 'unset', maxHeight: 'none' } : undefined}
                  >
                    {description}
                  </UrlPreviewDescription>
                </Text>
                {isLongText && !isExpanded && (
                  <Text
                    as="span"
                    {...unfolds(false, () => setIsExpanded(true))}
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
            {mediaGated && videoDocument && <MediaAutoLoadGate video onReveal={revealMedia} />}
            {!mediaGated && videoDocument && (
              <PreviewVideoFrame
                video={videoDocument}
                posterSrc={hasImage ? previewPosterUrl(mx, ogImage, useAuthentication) : null}
                useAuthentication={useAuthentication}
                accessToken={mx.getAccessToken()}
                onFailed={() => failVideo(videoDocument.url)}
              />
            )}
          </UrlPreviewContent>
        </>
      ),
    };
  };

  if (collapsed) {
    if (isImageLink) {
      return (
        <Chip
          variant="Secondary"
          radii="Pill"
          outlined
          onClick={expand}
          before={<Icon size="100" src={Icons.Eye} />}
        >
          <Text size="B300">Show image</Text>
        </Chip>
      );
    }
    return (
      <UrlPreview className={urlPreviewCss.UrlPreviewCollapsed} {...props} ref={ref}>
        <Box className={urlPreviewCss.UrlPreviewCollapsedBar} alignItems="Center" gap="200">
          <Box grow="Yes" style={{ minWidth: 0 }}>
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
              {tryDecodeURIComponent(url)}
            </Text>
          </Box>
          <IconButton
            size="300"
            radii="Pill"
            variant="Secondary"
            onClick={expand}
            aria-label="Show preview"
          >
            <Icon size="100" src={Icons.ChevronBottom} />
          </IconButton>
        </Box>
      </UrlPreview>
    );
  }

  if (autoLoadFetchGated && spoilerGated) {
    // Spoilered direct image link: the image is the whole card, so the chip
    // *is* the spoiler gate — no "View image" step in front of it.
    return (
      <Chip
        variant="Secondary"
        radii="Pill"
        outlined
        onClick={visibility.reveal}
        before={<Icon size="100" src={Icons.EyeBlind} />}
        title={visibility.tooltip}
      >
        <Text size="B300">{visibility.label}</Text>
      </Chip>
    );
  }

  if (autoLoadFetchGated) {
    // Direct image link with media auto-load off or the sender filtered: the
    // image is the whole preview, so nothing has been fetched — a compact chip
    // stands in for it. Other previews render normally (text loads) and gate
    // media per slot.
    // A spoiler revealed a moment ago still needs its Re-hide here: the
    // image embed that normally carries it has not mounted yet.
    return (
      <Box alignItems="Center" gap="100">
        <Chip
          variant="Secondary"
          radii="Pill"
          outlined
          onClick={revealMedia}
          before={<Icon size="100" src={filterMediaGated ? Icons.EyeBlind : Icons.Photo} />}
          title={
            filterMediaGated
              ? FILTERED_MEDIA_TITLE
              : 'Media auto-load is off — click to load this image'
          }
        >
          <Text size="B300">{filterMediaGated ? 'Filtered' : 'View image'}</Text>
        </Chip>
        {rehideLabel && (
          <IconButton
            size="300"
            radii="Pill"
            variant="Secondary"
            onClick={visibility.hide}
            aria-label={rehideLabel}
            title={rehideTitle}
          >
            <Icon size="100" src={Icons.EyeBlind} />
          </IconButton>
        )}
      </Box>
    );
  }

  const previewData = previewStatus.status === AsyncStatus.Success ? previewStatus.data : null;

  let loading: boolean;
  let previewContent: UrlPreviewRenderContent | null;
  if (isTwitter && !twitterSettled && previewData) {
    // The card already shown (the homeserver's, kept) stays while fxTwitter is
    // asked, and the answer is applied to it in place.
    loading = false;
    previewContent = renderContent(previewData);
  } else if (isTwitter && !twitterSettled) {
    // Still fetching fxTwitter data — its result (not Synapse) drives the embed.
    loading = true;
    previewContent = null;
  } else if (isTwitter && twitterHasData) {
    // Render straight from fxTwitter; Synapse preview isn't needed or requested.
    loading = false;
    previewContent = renderContent(previewData ?? EMPTY_PREVIEW);
  } else if (previewStatus.status === AsyncStatus.Error) {
    // Synapse fallback failed (non-Twitter, or fxTwitter returned nothing).
    loading = false;
    previewContent = null;
  } else if (previewData) {
    loading = false;
    previewContent = renderContent(previewData);
  } else {
    // Synapse fallback still in flight.
    loading = true;
    previewContent = null;
  }

  if (!loading && !previewContent) return null;

  const cardNode =
    !loading && previewContent?.withoutContainer ? (
      <Box className={urlPreviewCss.ImageEmbedWrap}>
        {previewContent.node}
        {rehideLabel && (
          <IconButton
            className={urlPreviewCss.ImageEmbedRehide}
            size="300"
            radii="Pill"
            variant="Secondary"
            onClick={visibility.hide}
            aria-label={rehideLabel}
            title={rehideTitle}
          >
            <Icon size="100" src={Icons.EyeBlind} />
          </IconButton>
        )}
        <IconButton
          className={urlPreviewCss.ImageEmbedClose}
          size="300"
          radii="Pill"
          variant="Secondary"
          onClick={collapse}
          aria-label="Hide image"
          title="Hide image"
        >
          <Icon size="100" src={Icons.Cross} />
        </IconButton>
      </Box>
    ) : (
      <UrlPreview
        {...props}
        className={classNames(rehideLabel && urlPreviewCss.UrlPreviewWithRehide, props.className)}
        ref={ref}
      >
        {rehideLabel && (
          <button
            type="button"
            className={urlPreviewCss.UrlPreviewRehide}
            onClick={visibility.hide}
            aria-label={rehideLabel}
            title={rehideTitle}
          >
            <Icon size="50" src={Icons.EyeBlind} />
          </button>
        )}
        <button
          type="button"
          className={urlPreviewCss.UrlPreviewClose}
          onClick={collapse}
          aria-label="Collapse preview"
          title="Collapse preview"
        >
          <Icon size="50" src={Icons.Cross} />
        </button>
        {!loading && previewContent?.node}
        {loading && !spoilerGated && (
          <Box data-preview-coming grow="Yes" alignItems="Center" justifyContent="Center">
            <Spinner variant="Secondary" size="400" />
          </Box>
        )}
      </UrlPreview>
    );

  return (
    <>
      {localImgViewer && (
        <AttachmentViewerOverlay open requestClose={() => setLocalImgViewer(null)}>
          <ImageViewer
            src={localImgViewer.src}
            alt={localImgViewer.alt}
            downloadUrls={localImgViewer.downloadUrls}
            requestClose={() => setLocalImgViewer(null)}
          />
        </AttachmentViewerOverlay>
      )}
      {spoilerGated ? (
        // Spoilered link: whole-card click-to-reveal gate, matching
        // ImageContent's behavior. The card is inert (pointer-events none) so
        // the link and the corner controls can't be hit until revealed.
        // Nothing is fetched before the first reveal; after a Re-hide the
        // text stays loaded but the media slots are gated again.
        // eslint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events
        <div className={urlPreviewCss.FilterGate} onClick={visibility.reveal}>
          <div
            className={urlPreviewCss.FilterGateContent}
            aria-hidden
            // `inert` keeps Tab from reaching the × and the link behind the
            // gate; React 18 has no typed prop for it, hence the spread.
            {...({ inert: '' } as Record<string, string>)}
          >
            {cardNode}
          </div>
          <Box
            className={urlPreviewCss.FilterGateOverlay}
            alignItems="Center"
            justifyContent="Center"
          >
            <Chip variant="Secondary" radii="Pill" size="500" outlined title={visibility.tooltip}>
              <Text size="B300">{visibility.label}</Text>
            </Chip>
          </Box>
        </div>
      ) : (
        <MediaGateFilteredContext.Provider value={filterMediaGated}>
          {cardNode}
        </MediaGateFilteredContext.Provider>
      )}
    </>
  );
});

type UrlPreviewHolderProps = Omit<React.ComponentProps<typeof Box>, 'wrap'> & {
  wrap?: boolean;
};

export const UrlPreviewHolder = as<'div', UrlPreviewHolderProps>(
  ({ children, wrap, ...props }, ref) => {
    const scrollRef = useRef<HTMLDivElement>(null);
    const backAnchorRef = useRef<HTMLDivElement>(null);
    const frontAnchorRef = useRef<HTMLDivElement>(null);
    const scrollMetricsRef = useRef({
      scrollLeft: 0,
      scrollWidth: 0,
      viewWidth: 0,
    });
    const followEndRafRef = useRef<number>(undefined);
    const resolversRef = useRef<Map<string, UrlPreviewImageResolver>>(new Map());
    const [resolverVersion, setResolverVersion] = useState(0);
    const [galleryViewer, setGalleryViewer] = useState<UrlPreviewGalleryViewerState | null>(null);
    const galleryViewerRef = useRef<UrlPreviewGalleryViewerState | null>(null);
    galleryViewerRef.current = galleryViewer;
    const galleryNavSequenceRef = useRef(0);
    const [backVisible, setBackVisible] = useState(true);
    const [frontVisible, setFrontVisible] = useState(true);

    const orderedPreviewUrls = useMemo(
      () =>
        React.Children.toArray(children)
          .map((child) => {
            if (!React.isValidElement<{ url?: string }>(child)) return undefined;
            return typeof child.props.url === 'string' ? child.props.url : undefined;
          })
          .filter((item): item is string => typeof item === 'string'),
      [children]
    );

    const findNeighborUrl = useCallback(
      (previewUrl: string, direction: -1 | 1): string | undefined => {
        const currentIndex = orderedPreviewUrls.indexOf(previewUrl);
        if (currentIndex === -1) return undefined;

        for (
          let cursor = currentIndex + direction;
          cursor >= 0 && cursor < orderedPreviewUrls.length;
          cursor += direction
        ) {
          const candidateUrl = orderedPreviewUrls[cursor];
          if (resolversRef.current.has(candidateUrl)) return candidateUrl;
        }
        return undefined;
      },
      [orderedPreviewUrls]
    );

    const handleCloseGalleryViewer = useCallback(() => {
      galleryNavSequenceRef.current += 1;
      setGalleryViewer((current) => {
        if (current?.ownedSrc) URL.revokeObjectURL(current.src);
        return null;
      });
    }, []);

    const registerResolver = useCallback(
      (previewUrl: string, resolver?: UrlPreviewImageResolver) => {
        if (resolver) {
          resolversRef.current.set(previewUrl, resolver);
        } else {
          resolversRef.current.delete(previewUrl);
        }
        setResolverVersion((current) => current + 1);
        setGalleryViewer((current) => {
          if (!current || current.previewUrl !== previewUrl) return current;
          return {
            ...current,
            prevUrl: findNeighborUrl(current.previewUrl, -1),
            nextUrl: findNeighborUrl(current.previewUrl, 1),
          };
        });
      },
      [findNeighborUrl]
    );

    const openImage = useCallback(
      (
        previewUrl: string,
        src: string,
        alt: string,
        ownedSrc: boolean,
        downloadUrls?: string[]
      ) => {
        galleryNavSequenceRef.current += 1;
        setGalleryViewer((current) => {
          if (current?.ownedSrc) URL.revokeObjectURL(current.src);
          return {
            previewUrl,
            src,
            alt,
            ownedSrc,
            downloadUrls,
            prevUrl: findNeighborUrl(previewUrl, -1),
            nextUrl: findNeighborUrl(previewUrl, 1),
            navigating: false,
          };
        });
      },
      [findNeighborUrl]
    );

    const navigateGalleryImage = useCallback(
      async (direction: -1 | 1) => {
        const { current } = galleryViewerRef;
        if (!current || current.navigating) return;

        const targetUrl = direction === -1 ? current.prevUrl : current.nextUrl;
        if (!targetUrl) return;

        const resolver = resolversRef.current.get(targetUrl);
        if (!resolver) {
          setGalleryViewer((state) => {
            if (!state) return state;
            return direction === -1
              ? { ...state, prevUrl: undefined }
              : { ...state, nextUrl: undefined };
          });
          return;
        }

        const sequence = galleryNavSequenceRef.current + 1;
        galleryNavSequenceRef.current = sequence;
        setGalleryViewer((state) => (state ? { ...state, navigating: true } : state));

        try {
          const resolved = await resolver();
          if (galleryNavSequenceRef.current !== sequence) {
            if (resolved?.ownedSrc) URL.revokeObjectURL(resolved.src);
            return;
          }

          if (!resolved) {
            setGalleryViewer((state) => {
              if (!state) return state;
              return direction === -1
                ? { ...state, prevUrl: undefined, navigating: false }
                : { ...state, nextUrl: undefined, navigating: false };
            });
            return;
          }

          setGalleryViewer((state) => {
            if (!state) {
              if (resolved.ownedSrc) URL.revokeObjectURL(resolved.src);
              return state;
            }
            if (state.ownedSrc) URL.revokeObjectURL(state.src);
            return {
              previewUrl: targetUrl,
              src: resolved.src,
              alt: resolved.alt,
              ownedSrc: resolved.ownedSrc,
              downloadUrls: resolved.downloadUrls,
              prevUrl: findNeighborUrl(targetUrl, -1),
              nextUrl: findNeighborUrl(targetUrl, 1),
              navigating: false,
            };
          });
        } catch {
          if (galleryNavSequenceRef.current !== sequence) return;
          setGalleryViewer((state) => (state ? { ...state, navigating: false } : state));
        }
      },
      [findNeighborUrl]
    );

    const handleGalleryPrev = useCallback(() => {
      navigateGalleryImage(-1);
    }, [navigateGalleryImage]);

    const handleGalleryNext = useCallback(() => {
      navigateGalleryImage(1);
    }, [navigateGalleryImage]);

    const galleryItems = useMemo<ImageViewerGalleryItem[]>(() => {
      if (resolverVersion < 0) return [];
      return orderedPreviewUrls
        .filter((previewUrl) => resolversRef.current.has(previewUrl))
        .map((previewUrl) => ({
          id: previewUrl,
          alt: tryDecodeURIComponent(previewUrl),
          resolveThumbnail: async () => {
            const resolver = resolversRef.current.get(previewUrl);
            if (!resolver) return null;
            return resolver();
          },
        }));
    }, [orderedPreviewUrls, resolverVersion]);

    const handleGallerySelect = useCallback(
      async (previewUrl: string) => {
        const { current } = galleryViewerRef;
        if (!current || current.previewUrl === previewUrl || current.navigating) return;

        const resolver = resolversRef.current.get(previewUrl);
        if (!resolver) return;

        const sequence = galleryNavSequenceRef.current + 1;
        galleryNavSequenceRef.current = sequence;
        setGalleryViewer((state) => (state ? { ...state, navigating: true } : state));

        try {
          const resolved = await resolver();
          if (galleryNavSequenceRef.current !== sequence) {
            if (resolved?.ownedSrc) URL.revokeObjectURL(resolved.src);
            return;
          }
          if (!resolved) {
            setGalleryViewer((state) => (state ? { ...state, navigating: false } : state));
            return;
          }

          setGalleryViewer((state) => {
            if (!state) {
              if (resolved.ownedSrc) URL.revokeObjectURL(resolved.src);
              return state;
            }
            if (state.ownedSrc) URL.revokeObjectURL(state.src);
            return {
              previewUrl,
              src: resolved.src,
              alt: resolved.alt,
              ownedSrc: resolved.ownedSrc,
              downloadUrls: resolved.downloadUrls,
              prevUrl: findNeighborUrl(previewUrl, -1),
              nextUrl: findNeighborUrl(previewUrl, 1),
              navigating: false,
            };
          });
        } catch {
          if (galleryNavSequenceRef.current !== sequence) return;
          setGalleryViewer((state) => (state ? { ...state, navigating: false } : state));
        }
      },
      [findNeighborUrl]
    );

    useEffect(
      () => () => {
        galleryNavSequenceRef.current += 1;
        const { current } = galleryViewerRef;
        if (current?.ownedSrc) URL.revokeObjectURL(current.src);
      },
      []
    );

    const galleryContextValue = useMemo<UrlPreviewGalleryContextValue>(
      () => ({
        registerResolver,
        openImage,
      }),
      [registerResolver, openImage]
    );

    const syncScrollButtons = useCallback(() => {
      const scroll = scrollRef.current;
      if (!scroll) {
        scrollMetricsRef.current = {
          scrollLeft: 0,
          scrollWidth: 0,
          viewWidth: 0,
        };
        setBackVisible(true);
        setFrontVisible(true);
        return;
      }

      scrollMetricsRef.current = {
        scrollLeft: Math.round(scroll.scrollLeft),
        scrollWidth: Math.round(scroll.scrollWidth),
        viewWidth: Math.round(scroll.clientWidth),
      };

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
      useCallback(
        (entries) => {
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
        },
        [wrap]
      ),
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
      if (backAnchor) intersectionObserver.observe(backAnchor);
      if (frontAnchor) intersectionObserver.observe(frontAnchor);
      return () => {
        if (backAnchor) intersectionObserver.unobserve(backAnchor);
        if (frontAnchor) intersectionObserver.unobserve(frontAnchor);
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

      let mounted = false;
      const resizeObserver = new ResizeObserver(() => {
        const previousMetrics = scrollMetricsRef.current;
        syncScrollButtons();

        if (!mounted) {
          mounted = true;
          return;
        }

        const nextMetrics = scrollMetricsRef.current;
        const widthIncreased = nextMetrics.scrollWidth > previousMetrics.scrollWidth;
        const wasPinnedToEnd =
          previousMetrics.scrollWidth - previousMetrics.viewWidth - previousMetrics.scrollLeft <= 2;

        if (!widthIncreased || !wasPinnedToEnd) {
          return;
        }

        if (followEndRafRef.current !== undefined) {
          cancelAnimationFrame(followEndRafRef.current);
        }
        followEndRafRef.current = requestAnimationFrame(() => {
          followEndRafRef.current = undefined;
          scroll.scrollTo({
            left: Math.max(scroll.scrollWidth - scroll.clientWidth, 0),
            behavior: 'auto',
          });
          syncScrollButtons();
        });
      });
      resizeObserver.observe(scroll);
      if (scroll.firstElementChild instanceof Element) {
        resizeObserver.observe(scroll.firstElementChild);
      }

      return () => {
        scroll.removeEventListener('scroll', syncScrollButtons);
        resizeObserver.disconnect();
        if (followEndRafRef.current !== undefined) {
          cancelAnimationFrame(followEndRafRef.current);
          followEndRafRef.current = undefined;
        }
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
        <UrlPreviewGalleryContext.Provider value={galleryContextValue}>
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
          {galleryViewer && (
            <AttachmentViewerOverlay open requestClose={handleCloseGalleryViewer}>
              <ImageViewer
                src={galleryViewer.src}
                alt={galleryViewer.alt}
                downloadUrls={galleryViewer.downloadUrls}
                requestClose={handleCloseGalleryViewer}
                canNavigatePrev={typeof galleryViewer.prevUrl === 'string'}
                canNavigateNext={typeof galleryViewer.nextUrl === 'string'}
                onNavigatePrev={handleGalleryPrev}
                onNavigateNext={handleGalleryNext}
                navigationBusy={galleryViewer.navigating}
                galleryItems={galleryItems}
                galleryCurrentId={galleryViewer.previewUrl}
                onGalleryItemSelect={handleGallerySelect}
              />
            </AttachmentViewerOverlay>
          )}
        </UrlPreviewGalleryContext.Provider>
      );
    }

    // A lone preview doesn't need the carousel — rendering it in the horizontal
    // Scroll makes a card wider than the viewport overflow and pop the "next"
    // arrow (awful for the common single-link case). Render it as a plain,
    // width-constrained block; keep the carousel only when there's more than one.
    const single = React.Children.toArray(children).filter(React.isValidElement).length <= 1;

    return (
      <UrlPreviewGalleryContext.Provider value={galleryContextValue}>
        {single ? (
          <Box
            direction="Column"
            className={css.SingleUrlPreviewHolder}
            {...props}
            ref={ref}
            style={{ marginTop: config.space.S200, position: 'relative' }}
          >
            {children}
          </Box>
        ) : (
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
                      aria-label="Scroll Back"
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
                        aria-label="Scroll Forward"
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
        )}
        {galleryViewer && (
          <AttachmentViewerOverlay open requestClose={handleCloseGalleryViewer}>
            <ImageViewer
              src={galleryViewer.src}
              alt={galleryViewer.alt}
              downloadUrls={galleryViewer.downloadUrls}
              requestClose={handleCloseGalleryViewer}
              canNavigatePrev={typeof galleryViewer.prevUrl === 'string'}
              canNavigateNext={typeof galleryViewer.nextUrl === 'string'}
              onNavigatePrev={handleGalleryPrev}
              onNavigateNext={handleGalleryNext}
              navigationBusy={galleryViewer.navigating}
              galleryItems={galleryItems}
              galleryCurrentId={galleryViewer.previewUrl}
              onGalleryItemSelect={handleGallerySelect}
            />
          </AttachmentViewerOverlay>
        )}
      </UrlPreviewGalleryContext.Provider>
    );
  }
);
