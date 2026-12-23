// The homeserver's media for the pages on the mock world: every address
// names a picture and its size (`photo-marsh-800x500`) and gets one drawn
// from its name, the same each time.

import zlib from 'node:zlib';

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(zlib.crc32(body), body.length + 4);
  return out;
};

/** A PNG of raw RGB rows. */
const png = (width, height, colorAt) => {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  let at = 0;
  for (let y = 0; y < height; y += 1) {
    at += 1;
    for (let x = 0; x < width; x += 1) {
      const color = colorAt(x, y);
      rows[at] = color[0];
      rows[at + 1] = color[1];
      rows[at + 2] = color[2];
      at += 3;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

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
  const picture = png(width, height, (x, y) =>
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
