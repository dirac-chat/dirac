// The client's `config.json`, answered in the page itself. A `route` for it
// turns the browser's caches off in the whole context, so that a picture
// already on the page is blank for a frame when it is mounted again (see
// `answeredPictures.mjs`).

/**
 * Gives every page of `context` this `config.json`; call it before the first
 * page loads.
 *
 * @param {import('playwright-core').BrowserContext} context
 * @param {Record<string, unknown>} config
 */
export const answerConfig = (context, config) =>
  context.addInitScript((json) => {
    const { fetch } = window;
    window.fetch = async (input, init) => {
      const { origin, pathname } = new URL(
        input instanceof Request ? input.url : input,
        window.location.href
      );
      const asked = origin === window.location.origin && pathname === '/config.json';
      return asked ? Response.json(json) : fetch(input, init);
    };
  }, config);
