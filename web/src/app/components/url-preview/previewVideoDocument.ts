type Playback = 'controls' | 'loop' | 'restart';

// WebKitGTK can freeze when seeking back to loop (see utils/media/videoLoop).
// The frame has an opaque origin, so the restart handler runs inside it.
const restartScript = `const video = document.querySelector('video');
let pausedByUser = false;
video.addEventListener('pause', () => {
  if (!video.ended) pausedByUser = true;
});
video.addEventListener('play', () => {
  pausedByUser = false;
});
video.addEventListener('ended', () => {
  if (!video.ended || pausedByUser) return;
  video.load();
  video.play().catch(() => undefined);
});`;

// The native CSP also needs this hash because srcdoc inherits the page's policy.
const restartScriptHash = 'sha256-nvZn5eML/K3WF6bAjJswiW3HZxWz/07zwN8qI7KGFUU=';

/** What a player tells the page when its video cannot be played. */
export const PREVIEW_VIDEO_FAILED = 'dirac-preview-video-failed';

// The page cannot look into the frame: the frame says so when its video
// could not be fetched or played, and the card shows its picture instead.
// In a block of its own: the restart script's names share the frame's scope.
const failedScript = `{
  const media = document.querySelector('video');
  const failed = () => parent.postMessage('${PREVIEW_VIDEO_FAILED}', '*');
  media.addEventListener('error', failed);
  media.querySelector('source').addEventListener('error', failed);
}`;

// As the restart script's, in the native policies too.
const failedScriptHash = 'sha256-g1L26j8c/vbN5VrILKhV49k76Fkon5ZfmBUE3YodTZI=';

const escapeAttribute = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** An HTTP(S) address, network-path references taken as HTTPS. */
const webUrl = (value: unknown): URL | null => {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  try {
    const url = new URL(raw.startsWith('//') ? `https:${raw}` : raw);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
};

/** A video of a link preview the player can show: what it plays, and how. */
export type PreviewVideo = {
  url: string;
  type: string;
  playback: Playback;
};

// The type of a video file by its name, for an address given without one.
const videoTypesByExtension: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mov: 'video/quicktime',
};

const typeByName = (url: URL): string | null => {
  const extension = url.pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  return (extension && videoTypesByExtension[extension]) || null;
};

/**
 * The video a link preview can play, or `null` where there is none: only a
 * video file gets a player. A page's `og:video` is often a page of a player
 * of its own (`text/html`, as YouTube's and Vimeo's are) or Flash, which
 * no `<video>` can play: those, and an address given without a type that
 * does not name a video file, show the card's picture instead.
 */
export function parsePreviewVideo(
  videoUrl: unknown,
  videoType: unknown,
  playback: Playback = 'controls'
): PreviewVideo | null {
  // Open Graph and external tweet videos may be hosted on any HTTP(S) origin,
  // as on the hosted app.
  const url = webUrl(videoUrl);
  if (!url) return null;
  const given = typeof videoType === 'string' ? videoType.trim() : '';
  if (given) {
    return /^video\/[\w.+-]+(\s*;.*)?$/i.test(given)
      ? { url: url.href, type: given, playback }
      : null;
  }
  const type = typeByName(url);
  return type ? { url: url.href, type, playback } : null;
}

/**
 * The still image a player shows before its video plays: an HTTP(S) address
 * the frame fetches itself, or a picture the page fetched, as a data: URL
 * (the frame's opaque origin cannot read the page's blob: URLs).
 */
export const previewPoster = (poster: unknown): string | null => {
  if (typeof poster !== 'string') return null;
  if (/^data:image\/[\w.+-]+;base64,[\w+/=]+$/.test(poster)) return poster;
  return webUrl(poster)?.href ?? null;
};

/**
 * The player's page. `started`: the reader pressed play on a video that is
 * loaded only then, which plays at once, with its controls.
 */
export function previewVideoDocument(
  video: PreviewVideo,
  poster: string | null = null,
  started = false
) {
  const { playback } = video;
  const autoplay = playback !== 'controls';
  const restart = playback === 'restart';
  const still = previewPoster(poster);
  const scriptSource = restart
    ? `'${failedScriptHash}' '${restartScriptHash}'`
    : `'${failedScriptHash}'`;
  let videoAttributes = autoplay ? 'autoplay muted playsinline' : 'controls playsinline';
  if (!autoplay && started) videoAttributes = 'controls autoplay playsinline';
  const posterAttribute = still ? ` poster="${escapeAttribute(still)}"` : '';
  return {
    // The sandbox's automatic features flag is lifted by allow-scripts.
    // The frame CSP still limits script execution independently, to the
    // fixed scripts here; the frame's origin stays opaque.
    sandbox: 'allow-scripts',
    allow: `${autoplay || started ? 'autoplay *; ' : ''}fullscreen *; picture-in-picture *`,
    srcDoc: `<!doctype html>
      <html>
        <head>
          <meta name="referrer" content="no-referrer">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${scriptSource}; style-src 'unsafe-inline'; media-src http: https:; img-src http: https: data:">
          <style>
            body { margin: 0; background-color: #000; display: flex; align-items: center; justify-content: center; height: 100vh; overflow: hidden; }
            video { width: 100%; height: 100%; object-fit: contain; }
          </style>
        </head>
        <body>
          <video ${videoAttributes}${
      playback === 'loop' ? ' loop' : ''
    }${posterAttribute} name="media">
            <source src="${escapeAttribute(video.url)}" type="${escapeAttribute(video.type)}">
          </video>
          <script>${failedScript}</script>
          ${restart ? `<script>${restartScript}</script>` : ''}
        </body>
      </html>`,
  };
}

export type PreviewVideoDocument = ReturnType<typeof previewVideoDocument>;

export function buildPreviewVideoDocument(
  videoUrl: unknown,
  videoType: unknown,
  playback: Playback = 'controls',
  poster: string | null = null
) {
  const video = parsePreviewVideo(videoUrl, videoType, playback);
  return video ? previewVideoDocument(video, poster) : null;
}
