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

export function parsePreviewVideo(
  videoUrl: unknown,
  videoType: unknown,
  playback: Playback = 'controls'
): PreviewVideo | null {
  // Open Graph and external tweet videos may be hosted on any HTTP(S) origin,
  // as on the hosted app.
  const url = webUrl(videoUrl);
  if (!url) return null;
  const type = (typeof videoType === 'string' && videoType.trim()) || 'video/mp4';
  return { url: url.href, type, playback };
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

export function previewVideoDocument(video: PreviewVideo, poster: string | null = null) {
  const { playback } = video;
  const autoplay = playback !== 'controls';
  const restart = playback === 'restart';
  const still = previewPoster(poster);
  const scriptSource = restart ? `'${restartScriptHash}'` : "'none'";
  const videoAttributes = autoplay ? 'autoplay muted playsinline' : 'controls playsinline';
  const posterAttribute = still ? ` poster="${escapeAttribute(still)}"` : '';
  return {
    // The sandbox's automatic features flag is lifted by allow-scripts.
    // The frame CSP still limits script execution independently.
    sandbox: autoplay ? 'allow-scripts' : '',
    allow: `${autoplay ? 'autoplay *; ' : ''}fullscreen *; picture-in-picture *`,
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
