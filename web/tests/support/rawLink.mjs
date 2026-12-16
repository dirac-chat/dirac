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
              `${base}link/take?connection=${link.connection}&key=${encodeURIComponent(link.key)}`,
              { cache: 'no-store', headers: { Accept: `application/json; after=${after}` } }
            );
            if (response.status === 409 || response.status === 410) return;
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

/** Sends one command at a time through the suite's connection. */
export async function rawRequests(page, steps) {
  await page.evaluate(installRawLink);
  return page.evaluate(async (requests) => {
    const answers = [];
    let deliver;
    const link = await /** @type {any} */ (window).__diracRawLink((down) => {
      if (down.t === 'res' && down.id === answers.length + 1) deliver(down);
    });
    try {
      // eslint-disable-next-line no-restricted-syntax
      for (const [account, method, params] of requests) {
        let timer;
        const answer = new Promise((resolve, reject) => {
          deliver = resolve;
          timer = setTimeout(() => reject(new Error(`${method} timed out`)), 90_000);
        });
        try {
          const down = await Promise.race([
            answer,
            link
              .send({
                t: 'req',
                id: answers.length + 1,
                ...(account ? { account: account === 'begun' ? answers[0].account : account } : {}),
                method,
                params,
              })
              .then(() => answer),
          ]);
          if (!down.ok) throw new Error(`${method}: ${down.error?.code}`);
          answers.push(down.result ?? {});
        } finally {
          clearTimeout(timer);
        }
      }
      return answers;
    } finally {
      link.close();
    }
  }, steps);
}

export async function rawSignIn(page, server, { user, password }) {
  const answers = await rawRequests(page, [
    [null, 'accounts.beginLogin', {}],
    ['begun', 'auth.discover', { server }],
    ['begun', 'auth.loginPassword', { server, user, password }],
  ]);
  return answers[2].account ?? answers[0].account;
}
