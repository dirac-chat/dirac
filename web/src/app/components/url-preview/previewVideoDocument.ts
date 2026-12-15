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

// The shade that keeps the play button in sight on a light still image goes
// once the video is played: from then on the video's own picture shows.
const shadeScript = `document.querySelector('video').addEventListener('play', () => {
  document.body.classList.add('played');
}, { once: true });`;

// The native CSP also needs these hashes because srcdoc inherits the page's policy.
export const restartScriptHash = 'sha256-nvZn5eML/K3WF6bAjJswiW3HZxWz/07zwN8qI7KGFUU=';
export const shadeScriptHash = 'sha256-eAOxJxtoJaI53wjopAF09RzSmhjJhyBBELeJkaNVyjk=';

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
  // A video that waits for a tap shows its button over the still image.
  const shade = Boolean(still) && playback === 'controls';
  let script = '';
  if (restart) script = restartScript;
  else if (shade) script = shadeScript;
  let scriptSource = "'none'";
  if (restart) scriptSource = `'${restartScriptHash}'`;
  else if (shade) scriptSource = `'${shadeScriptHash}'`;
  const videoAttributes = autoplay ? 'autoplay muted playsinline' : 'controls playsinline';
  const posterAttribute = still ? ` poster="${escapeAttribute(still)}"` : '';
  return {
    // The sandbox's automatic features flag is lifted by allow-scripts.
    // The frame CSP still limits script execution independently.
    sandbox: autoplay || script ? 'allow-scripts' : '',
    allow: `${autoplay ? 'autoplay *; ' : ''}fullscreen *; picture-in-picture *`,
    srcDoc: `<!doctype html>
      <html>
        <head>
          <meta name="referrer" content="no-referrer">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${scriptSource}; style-src 'unsafe-inline'; media-src http: https:; img-src http: https: data:">
          <style>
            body { margin: 0; background-color: #000; display: flex; align-items: center; justify-content: center; height: 100vh; overflow: hidden; }
            video { width: 100%; height: 100%; object-fit: contain; }
            .shade { position: fixed; inset: 0; pointer-events: none; background: radial-gradient(circle at center, rgba(0, 0, 0, 0.4) 0, rgba(0, 0, 0, 0.4) 40px, rgba(0, 0, 0, 0) 84px), linear-gradient(to top, rgba(0, 0, 0, 0.55) 0, rgba(0, 0, 0, 0) 64px); }
            .played .shade { display: none; }
          </style>
        </head>
        <body>
          <video ${videoAttributes}${
      playback === 'loop' ? ' loop' : ''
    }${posterAttribute} name="media">
            <source src="${escapeAttribute(video.url)}" type="${escapeAttribute(video.type)}">
          </video>
          ${shade ? '<div class="shade"></div>' : ''}
          ${script ? `<script>${script}</script>` : ''}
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
