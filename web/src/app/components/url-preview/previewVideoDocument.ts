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

export function buildPreviewVideoDocument(
  videoUrl: unknown,
  videoType: unknown,
  playback: Playback = 'controls'
) {
  if (typeof videoUrl !== 'string') return null;
  const rawUrl = videoUrl.trim();
  let url: URL;
  try {
    // Network-path references in metadata use HTTPS, as on the hosted app.
    url = new URL(rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl);
  } catch {
    return null;
  }
  // Open Graph and external tweet videos may be hosted on any HTTP(S) origin.
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;

  const type = (typeof videoType === 'string' && videoType.trim()) || 'video/mp4';
  const autoplay = playback !== 'controls';
  const restart = playback === 'restart';
  const videoAttributes = autoplay ? 'autoplay muted playsinline' : 'controls playsinline';
  const scriptSource = restart ? `'${restartScriptHash}'` : "'none'";
  return {
    // The sandbox's automatic features flag is lifted by allow-scripts.
    // The frame CSP still limits script execution independently.
    sandbox: autoplay ? 'allow-scripts' : '',
    allow: `${autoplay ? 'autoplay *; ' : ''}fullscreen *; picture-in-picture *`,
    srcDoc: `<!doctype html>
      <html>
        <head>
          <meta name="referrer" content="no-referrer">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${scriptSource}; style-src 'unsafe-inline'; media-src http: https:">
          <style>
            body { margin: 0; background-color: #000; display: flex; align-items: center; justify-content: center; height: 100vh; overflow: hidden; }
            video { width: 100%; height: 100%; object-fit: contain; }
          </style>
        </head>
        <body>
          <video ${videoAttributes}${playback === 'loop' ? ' loop' : ''} name="media">
            <source src="${escapeAttribute(url.href)}" type="${escapeAttribute(type)}">
          </video>
          ${restart ? `<script>${restartScript}</script>` : ''}
        </body>
      </html>`,
  };
}

export type PreviewVideoDocument = NonNullable<ReturnType<typeof buildPreviewVideoDocument>>;
