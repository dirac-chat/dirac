/**
 * Runs in the app's page: defines `window.__diracRawLink(onDown)`, a
 * connection of a suite's own to the app's backend, spoken as the page's
 * transport speaks it (`web/src/backend/tauriTransport.ts`): batches go up
 * numbered through `send`, the backend's numbered messages are taken under
 * the media scheme. It resolves to `{ send(messages), close() }`; every
 * message of the backend goes to `onDown`, once, in order. Connecting takes
 * the place of the page's own connection, so it waits for the page to have
 * connected first: the app connects only once its configuration is loaded
 * and it renders, which on a slow phone comes seconds after the document has
 * loaded, and a page that connected after the suite would take the window
 * back while a command of the suite waits, its answer going to a connection
 * that is gone. Should another connection take the window anyway, `onGone`
 * hears it at once.
 *
 * Playwright: `await page.evaluate(installRawLink)`; WebDriver: put
 * `(${installRawLink})();` at the start of the script.
 */
/* eslint-disable no-await-in-loop, no-loop-func */
export function installRawLink() {
  /** @type {any} */
  const page = window;
  const sleep = (/** @type {number} */ ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  /**
   * Resolves once the window has a connection: the page's own, or one a
   * suite made in this document before. A probe that names no connection
   * says only whether there is one (`HostState::connection`), and a page
   * that starts loading has none until it connects.
   */
  const windowConnected = async (/** @type {any} */ invoke) => {
    const deadline = Date.now() + 90_000;
    for (;;) {
      try {
        await invoke('plugin:dirac-host-tauri|probe', {
          connection: Number.MAX_SAFE_INTEGER,
          number: 0,
        });
        return;
      } catch (error) {
        if (String(error) === 'the page that sent this has been replaced') return;
      }
      if (Date.now() > deadline) {
        throw new Error("the app's page did not connect to its backend in 90 s");
      }
      await sleep(100);
    }
  };
  page.__diracRawLink = async (
    /** @type {(down: any) => void} */ onDown,
    /** @type {((why: string) => void) | undefined} */ onGone
  ) => {
    const { invoke, convertFileSrc } = page.__TAURI_INTERNALS__;
    let base = convertFileSrc('', 'dirac-media');
    if (!base.endsWith('/')) base += '/';
    let after = 0;
    let batch = 0;
    let closed = false;
    await windowConnected(invoke);
    return invoke('plugin:dirac-host-tauri|connect').then((/** @type {any} */ link) => {
      const gone = (/** @type {string} */ why) => {
        if (closed) return;
        closed = true;
        onGone?.(why);
      };
      const take = async () => {
        while (!closed) {
          try {
            const response = await fetch(
              `${base}link/take?connection=${link.connection}&key=${encodeURIComponent(link.key)}`,
              { cache: 'no-store', headers: { Accept: `application/json; after=${after}` } }
            );
            if (response.status === 409) {
              gone("another connection took the suite's window");
              return;
            }
            if (response.status === 410) {
              gone("the suite's link lost messages");
              return;
            }
            if (response.ok) {
              const { first, downs } = await response.json();
              downs.forEach((/** @type {any} */ down, /** @type {number} */ index) => {
                if (first + index <= after) return;
                after = first + index;
                onDown(down);
              });
            }
          } catch {
            await sleep(200);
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
          }).catch((/** @type {any} */ error) => {
            if (String(error) === 'the page that sent this has been replaced') {
              gone("another connection took the suite's window");
            }
            throw error;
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
    let fail;
    let lost;
    const link = await /** @type {any} */ (window).__diracRawLink(
      (down) => {
        if (down.t === 'res' && down.id === answers.length + 1) deliver(down);
      },
      (why) => {
        lost = why;
        fail?.(new Error(why));
      }
    );
    try {
      // eslint-disable-next-line no-restricted-syntax
      for (const [account, method, params] of requests) {
        let timer;
        const answer = new Promise((resolve, reject) => {
          deliver = resolve;
          fail = (error) => reject(new Error(`${method}: ${error.message}`));
          if (lost) fail(new Error(lost));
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
