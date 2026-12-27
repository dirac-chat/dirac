// No suite reaches a host but the servers it was given: whatever a page, its
// workers or its service worker asks elsewhere is refused here, and the suite
// fails with the names of those hosts, unless they are names kept for examples
// and tests, which are nobody's homeserver. A suite has this by whatever opens its
// browser: `homeserver.mjs`, `backendBrowser.mjs` and `harnessBrowser.mjs`
// load it, the others do so themselves (`ownHosts.test.mjs`).

/* eslint-disable no-param-reassign */

import http from 'node:http';
import { chromium, firefox, webkit } from 'playwright-core';

/**
 * This machine, and the names of test servers: no public host has one under
 * `.test`, and a homeserver names its own pages by it. A suite adds an address
 * it means to ask itself.
 */
export const ownHosts = ['127.0.0.1', 'localhost', '[::1]', '.test'];
const CONFIG = '**/config.json';
// RFC 2606 and RFC 6761.
const RESERVED = /(?:^|\.)(?:test|example|invalid|localhost|example\.(?:com|net|org))$/i;

/**
 * WebKit routes nothing once the page has its service worker: after a reload
 * the app would read its own `config.json`, which names public homeservers.
 * What a suite routes that file to is given by the page itself instead. As
 * with a route, the suite is asked for it each time the page asks.
 */
const giveConfigInPage = (context) => {
  const route = context.route.bind(context);
  let answer;
  context.route = async (url, handler, options) => {
    if (url === CONFIG) {
      const known = answer !== undefined;
      answer = handler;
      if (!known) {
        await context.exposeFunction('suiteConfig', async () => {
          let config;
          await answer({
            fulfill: ({ json }) => {
              config = json;
            },
          });
          return config;
        });
        await context.addInitScript(() => {
          const fetchFromNetwork = window.fetch.bind(window);
          window.fetch = (input, init) => {
            const { href, origin } = window.location;
            const asked = new URL(input instanceof Request ? input.url : input, href);
            return asked.origin === origin && asked.pathname.endsWith('/config.json')
              ? /** @type {any} */ (window).suiteConfig().then((config) => Response.json(config))
              : fetchFromNetwork(input, init);
          };
        });
      }
    }
    return route(url, handler, options);
  };
};

/** A proxy that lets nothing through and tells `told` which host was asked for. */
export const refusingProxy = (told) =>
  new Promise((resolve) => {
    const server = http.createServer((request) => {
      told(new URL(request.url ?? '', 'http://unknown').hostname);
      request.socket.destroy();
    });
    server.on('connect', (request, socket) => {
      told((request.url ?? 'unknown').replace(/:\d+$/, ''));
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    });
    // Nothing of it keeps a suite running that is through.
    server.on('connection', (socket) => socket.unref());
    server.listen(0, '127.0.0.1', () => {
      server.unref();
      const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
      resolve(`http://127.0.0.1:${port}`);
    });
  });

/**
 * Has every context that `engines` open ask `proxy()` for any host but `own`;
 * `proxy(true)` for a profile on the disk, whose browser asks through it as well.
 */
export const keepToOwnHosts = (engines, proxy, own = ownHosts) => {
  const guarded = async (options = {}, profile = false) =>
    options.proxy
      ? options
      : { ...options, proxy: { server: await proxy(profile), bypass: own.join(',') } };
  engines.forEach((engine) => {
    const opened = (context) => {
      if (engine.name() === 'webkit') giveConfigInPage(context);
      return context;
    };
    ['launch', 'connect'].forEach((name) => {
      const open = engine[name].bind(engine);
      engine[name] = async (...args) => {
        const browser = await open(...args);
        // One that is sent elsewhere as a whole keeps its way.
        const { args: flags = [], proxy: ownProxy } = (name === 'launch' && args[0]) || {};
        if (ownProxy || flags.some((flag) => /^--(proxy-server|host-resolver-rules)=/.test(flag))) {
          return browser;
        }
        // `browser.newPage` makes its context with this as well.
        const newContext = browser.newContext.bind(browser);
        browser.newContext = async (options) => opened(await newContext(await guarded(options)));
        return browser;
      };
    });
    const persistent = engine.launchPersistentContext.bind(engine);
    engine.launchPersistentContext = async (folder, options) =>
      opened(await persistent(folder, await guarded(options, true)));
  });
};

/** Whether a name is kept for examples and tests. */
export const isReserved = (host) => RESERVED.test(host);

/**
 * Hosts a suite has a page open on purpose, and answers for them itself.
 * They are refused as any other: only WebKit asks for them all the same, where
 * it opens an address in a new tab, and the suite does not fail for it.
 */
export const answeredHosts = new Set();

/**
 * What a browser asks by itself, whatever the page: Chrome, unlike Playwright's
 * Chromium, asks how to fill in the fields of a form. Refused as any other.
 */
const BROWSERS_OWN = new Set(['content-autofill.googleapis.com']);

/**
 * An installed Chrome with a profile on the disk also looks there for updates
 * of its parts. With any other context that is not asked through the proxy.
 */
const CHROMES_UPDATES =
  /^(?:(?:[a-z0-9-]+\.)*gvt1\.com|(?:update|optimizationguide-pa)\.googleapis\.com|clients\d?\.google\.com|www\.gstatic\.com)$/;

const asked = new Set();
/** @type {Map<boolean, Promise<string>>} */
const proxies = new Map();
keepToOwnHosts([chromium, firefox, webkit], (profile = false) => {
  const known = proxies.get(profile);
  if (known) return known;
  const proxy = refusingProxy((host) => {
    if (isReserved(host) || answeredHosts.has(host) || BROWSERS_OWN.has(host)) return;
    if (!(profile && CHROMES_UPDATES.test(host))) asked.add(host);
  });
  proxies.set(profile, proxy);
  return proxy;
});
process.on('exit', () => {
  if (asked.size === 0) return;
  console.error(
    `FAILED: asked for hosts that are not the suite's: ${[...asked].sort().join(', ')}`
  );
  process.exitCode ||= 1;
});
