// The homeserver's media for the pages on the mock world: every address
// names a picture and its size (`photo-marsh-800x500`) and gets one drawn
// from its name, the same each time.

import { encodePng } from './png.mjs';

const drawn = new Map();
/** The picture a media ID names, in its own size. */
export const pictureOf = (mediaId) => {
  const kept = drawn.get(mediaId);
  if (kept) return kept;
  const [, w, h] = mediaId.match(/-(\d+)x(\d+)$/) ?? [undefined, '64', '64'];
  const width = Number(w);
  const height = Number(h);
  let hash = 7;
  for (const letter of mediaId) hash = (hash * 31 + letter.charCodeAt(0)) >>> 0;
  const light = [120 + (hash % 100), 120 + ((hash >>> 8) % 100), 120 + ((hash >>> 16) % 100)];
  const dark = light.map((part) => part - 60);
  const picture = encodePng(width, height, (x, y) =>
    // A sun over a hill, so that a crop, a turn or a stretch shows.
    (x - width * 0.7) ** 2 + (y - height * 0.3) ** 2 < (Math.min(width, height) * 0.15) ** 2 ||
    y > height * 0.65 + (x / width) * height * 0.2
      ? dark
      : light
  );
  drawn.set(mediaId, picture);
  return picture;
};

/** The mock homeserver's address, which nothing real answers. */
export const HOMESERVER = 'https://matrix.example.org';

/**
 * Has a page's requests for media answered here, and nothing leave the
 * machine. `cdp` is the page's own debug session: Playwright's `route` would
 * turn the browser's cache off, and with it the compiled code kept there.
 */
export const answerPictures = async (cdp) => {
  cdp.on('Fetch.requestPaused', ({ requestId, request }) => {
    const url = new URL(request.url);
    const media = url.pathname.match(/\/media\/(?:v3\/)?(?:thumbnail|download)\/[^/]+\/([^/]+)/);
    const found = url.origin === HOMESERVER && media;
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      ...(found && { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=3600' }),
    };
    cdp
      .send('Fetch.fulfillRequest', {
        requestId,
        responseCode: found ? 200 : 404,
        responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })),
        body: found ? pictureOf(decodeURIComponent(media[1])).toString('base64') : '',
      })
      // The page may be gone by now.
      .catch(() => undefined);
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] });
};
