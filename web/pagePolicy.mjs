// The policy each view of the client is sent with, from its one definition
// (page-policy.json): the apps' window, the web client, and the pages a Dirac
// server and the desktop app serve to browser tabs. Every difference between
// them is an entry there with a kind that names why it leaves every feature
// as the window has it.

import { readFileSync } from 'node:fs';

export const definition = JSON.parse(
  readFileSync(new URL('./page-policy.json', import.meta.url), 'utf8'),
);

export const HOSTS = Object.keys(definition.hosts);
/** The hosts that serve the web build's `_headers` to a browser. */
export const SERVED = ['web', 'server', 'desktopTab'];

/** Sources, with `$name` replaced by the hashes of that name. */
const expand = (sources, socket) =>
  sources.flatMap((source) => {
    if (source === '$socket') return socket ? [socket] : [];
    if (source.startsWith('$')) {
      const hashes = definition.hashes[source.slice(1)];
      if (!hashes) throw new Error(`page-policy.json names no hashes ${source}`);
      return hashes;
    }
    return [source];
  });

/** The entries of `differences` for `host` and `page`, in a call mode or none. */
export const differencesFor = (host, page, mode) =>
  definition.differences.filter(
    (entry) =>
      entry.hosts.includes(host) &&
      entry.page === page &&
      (entry.mode === undefined || entry.mode === mode),
  );

/**
 * The policy `host` sends with `page` (`app` or `call`), as a map of
 * directive to sources. `mode` is the call mode of a server's frame
 * (`off`, `relayed`), `socket` its WebSocket origin.
 * @param {string} host
 * @param {string} page
 * @param {{ mode?: string, socket?: string }} [given]
 */
export function policy(host, page, { mode, socket } = {}) {
  if (!definition.hosts[host]) throw new Error(`no host ${host}`);
  // Tauri sends one policy with every page it serves.
  const base = definition.pages[host === 'window' ? 'app' : page];
  if (host === 'window' && page !== 'app') return policy(host, 'app');
  if (!base) throw new Error(`no page ${page}`);
  const result = new Map();
  // What a host adds of its own is a second policy (`hostPolicy`).
  const entries = differencesFor(host, page, mode).filter(
    (entry) => host === 'window' || entry.hosts.includes('web'),
  );
  // What a served page adds comes first, as `_headers` writes it.
  entries
    .filter((entry) => entry.directive && entry.sources && !(entry.directive in base))
    .filter((entry) => entry.mode === undefined)
    .forEach((entry) => result.set(entry.directive, expand(entry.sources, socket)));
  Object.entries(base).forEach(([directive, sources]) => {
    const set = entries.find(
      (entry) => entry.directive === directive && entry.sources && entry.mode === undefined,
    );
    let expanded = expand(set ? set.sources : sources, socket);
    entries
      .filter((entry) => entry.directive === directive && entry.omit)
      .forEach((entry) => {
        const omitted = new Set(expand([entry.omit], socket));
        expanded = expanded.filter((source) => !omitted.has(source));
      });
    result.set(directive, expanded);
  });
  return result;
}

/**
 * What a host that serves the web build adds of its own beside it, as a
 * second policy: the entries for `host` and `page` that the web client has
 * not, in the call mode `mode` (`off`, `relayed`, `open`) or none.
 */
export function hostPolicy(host, page, mode, socket) {
  const result = new Map();
  definition.differences
    .filter(
      (entry) =>
        entry.hosts.includes(host) &&
        !entry.hosts.includes('web') &&
        entry.page === page &&
        entry.mode === mode &&
        entry.directive &&
        entry.sources,
    )
    .forEach((entry) => result.set(entry.directive, expand(entry.sources, socket)));
  return result;
}

/** A policy map as the header's text. */
export const policyText = (map) =>
  [...map].map(([directive, sources]) => [directive, ...sources].join(' ')).join('; ');

/** The headers other than the policy that a served `page` is sent with. */
export const servedHeaders = (page) => Object.entries(definition.headers[page]);

/** The headers `host` adds to every answer (`[name, value]`). */
export const hostHeaders = (host) =>
  definition.differences
    .filter((entry) => entry.header && entry.hosts.includes(host))
    .map((entry) => [entry.header, entry.value]);
