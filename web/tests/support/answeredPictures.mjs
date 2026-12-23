// The homeserver's pictures of a harness page (`/__media/…`), answered in the
// page itself. `page.route` turns the browser's caches off, since Chromium 161
// also the one it draws a picture from that it has decoded before: a picture
// mounted again, or swapped in after it was decoded, then leaves its place
// empty for a frame, which nobody sees outside of such a test.

/**
 * Answers every picture the page asks for with `picture`, a PNG; call it
 * before the page loads. `ask` gets the address of each, also of one asked for
 * past `fetch`, as by an address given to an image, which is not answered.
 *
 * @param {import('playwright-core').Page} page
 * @param {Buffer} picture
 * @param {(url: string) => unknown} ask
 * @param {Record<string, { type: string; bytes: Buffer }>} [others] the answer
 *   for addresses that contain the key, instead of `picture`
 */
export const answerPictures = async (page, picture, ask, others = {}) => {
  await page.exposeFunction('askedForPicture', ask);
  const answers = [
    ...Object.entries(others).map(([part, { type, bytes }]) => ({
      part,
      type,
      encoded: bytes.toString('base64'),
    })),
    { part: '', type: 'image/png', encoded: picture.toString('base64') },
  ];
  await page.addInitScript((given) => {
    const { fetch } = window;
    const pictures = given.map(({ part, type, encoded }) => ({
      part,
      type,
      bytes: Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0)),
    }));
    window.fetch = async (input, init) => {
      const { url } = new Request(input, init);
      if (!url.includes('/__media/')) return fetch(input, init);
      await Reflect.get(window, 'askedForPicture')(url);
      const { type, bytes } = pictures.find(({ part }) => url.includes(part));
      return new Response(bytes.slice(), { headers: { 'content-type': type } });
    };
  }, answers);
  page.on('request', (request) => {
    if (request.url().includes('/__media/')) ask(request.url());
  });
};
