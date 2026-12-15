/**
 * Runs in the app's page: defines `window.__diracRawLink(onDown)`, a
 * connection of a suite's own to the app's backend, spoken as the page's
 * transport speaks it (`web/src/backend/tauriTransport.ts`): batches go up
 * numbered through `send`, the backend's numbered messages are taken under
 * the media scheme. It resolves to `{ send(messages), close() }`; every
 * message of the backend goes to `onDown`, once, in order. Connecting takes
 * the place of the page's own connection.
 *
 * Playwright: `await page.evaluate(installRawLink)`; WebDriver: put
 * `(${installRawLink})();` at the start of the script.
 */
/* eslint-disable no-await-in-loop, no-loop-func */
export function installRawLink() {
  /** @type {any} */
  const page = window;
  page.__diracRawLink = (/** @type {(down: any) => void} */ onDown) => {
    const { invoke, convertFileSrc } = page.__TAURI_INTERNALS__;
    let base = convertFileSrc('', 'dirac-media');
    if (!base.endsWith('/')) base += '/';
    let after = 0;
    let batch = 0;
    let closed = false;
    return invoke('plugin:dirac-host-tauri|connect').then((/** @type {any} */ link) => {
      const take = async () => {
        while (!closed) {
          try {
            const response = await fetch(
              `${base}link/take?connection=${link.connection}&key=${encodeURIComponent(
                link.key
              )}&after=${after}`,
              { cache: 'no-store' }
            );
            if (response.status === 410) return;
            if (response.ok) {
              const { first, downs } = await response.json();
              downs.forEach((/** @type {any} */ down, /** @type {number} */ index) => {
                if (first + index <= after) return;
                after = first + index;
                onDown(down);
              });
            }
          } catch {
            await new Promise((resolve) => {
              setTimeout(resolve, 200);
            });
          }
        }
      };
      take();
      return {
        send: (/** @type {any} */ messages) => {
          batch += 1;
          return invoke('plugin:dirac-host-tauri|send', {
            connection: link.connection,
            batch,
            messages: [].concat(messages),
          });
        },
        close: () => {
          closed = true;
        },
      };
    });
  };
}
