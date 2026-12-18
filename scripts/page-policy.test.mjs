// Every view of the client is sent the policy of web/page-policy.json, and no
// view is stricter than the apps' window without an entry that says why, of a
// kind that leaves every feature as the window has it. The Dirac server's and
// the desktop app's tabs serve the web build's `_headers` unchanged
// (backend/host-server: web.rs and tests/tabs.rs check that side).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  HOSTS,
  SERVED,
  definition,
  differencesFor,
  hostHeaders,
  hostPolicy,
  policy,
  policyText,
  servedHeaders,
} from '../web/pagePolicy.mjs';
import { effectiveHeaders } from '../web/deploymentHeaders.mjs';
import { parseCsp, tauriPagePolicy } from './tauri-csp.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const security = JSON.parse(read('src-tauri/tauri.conf.json')).app.security;
const headers = read('web/public/_headers');

/**
 * The kinds an entry may have. Each leaves every feature as the window has
 * it (page-policy.json says how). A kind that would switch a feature off in
 * one view may never be added here: make the feature work there instead.
 */
const KINDS = [
  'notFramed',
  'callFrameFramesItself',
  'tauriHashesItself',
  'noHomeserver',
  'ownerCallMode',
];

const isHash = (source) => /^'sha(256|384|512)-/.test(source);

/** What the window sends with a page, as Tauri makes it from tauri.conf.json. */
const windowPolicy = () => tauriPagePolicy(security, read('web/index.html'));

/**
 * The directives in which `sent` refuses something the window allows: one
 * the window does not have at all, or one missing a source the window has.
 * Hashes are each view's own, for its own inline scripts.
 */
export const stricterThanWindow = (sent, window) =>
  [...sent].flatMap(([directive, sources]) => {
    const allowed = window.get(directive);
    if (!allowed) return [directive];
    const missing = allowed.filter((source) => !isHash(source) && !sources.includes(source));
    return missing.length > 0 ? [directive] : [];
  });

test('the web client sends exactly the definition', () => {
  for (const [page, path] of [
    ['app', '/'],
    ['app', '/home/!room:example.org'],
    ['call', '/public/element-call/index.html'],
  ]) {
    const sent = effectiveHeaders(headers, path);
    assert.equal(sent.get('content-security-policy'), policyText(policy('web', page)), path);
    servedHeaders(page).forEach(([name, value]) =>
      assert.equal(sent.get(name.toLowerCase()), value, `${path} ${name}`),
    );
  }
});

test('the window is sent exactly the definition', () => {
  assert.equal(security.csp, policyText(policy('window', 'app')));
});

test('the server and the desktop tabs serve the web client policy itself', () => {
  for (const host of ['server', 'desktopTab']) {
    for (const page of ['app', 'call']) {
      assert.equal(policyText(policy(host, page)), policyText(policy('web', page)), host);
    }
  }
});

test('no view is stricter than the window without an entry that says why', () => {
  const window = windowPolicy();
  // Tauri adds the hashes of index.html's inline scripts: in the end the
  // window allows what the served pages allow.
  definition.hashes.indexScripts.forEach((hash) =>
    assert.ok(window.get('script-src').includes(hash), hash),
  );
  for (const host of HOSTS) {
    for (const page of ['app', 'call']) {
      for (const mode of page === 'call' ? ['off', 'relayed', 'open'] : [undefined]) {
        const sent = new Map([...policy(host, page), ...hostPolicy(host, page, mode, 'wss://x')]);
        const explained = new Set(
          differencesFor(host, page, mode)
            .filter((entry) => entry.directive)
            .map((entry) => entry.directive),
        );
        const unexplained = stricterThanWindow(sent, window).filter((d) => !explained.has(d));
        assert.deepEqual(unexplained, [], `${host} ${page} ${mode ?? ''}`);
      }
    }
  }
});

test('the check sees a stricter view', () => {
  const window = parseCsp("frame-src 'self' https://www.youtube-nocookie.com; worker-src 'self'");
  assert.deepEqual(
    stricterThanWindow(parseCsp("frame-src 'self'; img-src 'self'; worker-src 'self'"), window),
    ['frame-src', 'img-src'],
  );
  assert.deepEqual(stricterThanWindow(parseCsp("worker-src 'self' blob:"), window), []);
});

test('every difference has a known kind, a host and something it changes', () => {
  assert.deepEqual(Object.keys(definition.kinds).sort(), [...KINDS].sort());
  Object.values(definition.kinds).forEach((why) => assert.ok(why.length > 40, why));
  definition.differences.forEach((entry) => {
    const what = JSON.stringify(entry);
    assert.ok(KINDS.includes(entry.kind), what);
    assert.ok(entry.hosts.length > 0, what);
    entry.hosts.forEach((host) => assert.ok(HOSTS.includes(host), what));
    assert.ok(entry.header ? entry.value : entry.directive && (entry.sources || entry.omit), what);
  });
  // Each kind changes only what it names, where it names it.
  const only = {
    notFramed: (e) => e.directive === 'frame-ancestors' && e.hosts.every((h) => SERVED.includes(h)),
    callFrameFramesItself: (e) =>
      e.page === 'call' && e.directive === 'frame-src' && !e.hosts.includes('window'),
    tauriHashesItself: (e) => e.directive === 'script-src' && e.omit && e.hosts.join() === 'window',
    // The one thing a server's tab must not do: contact the homeserver.
    noHomeserver: (e) =>
      e.page === 'app' &&
      e.mode === undefined &&
      e.directive === 'connect-src' &&
      e.hosts.join() === 'server' &&
      ["'self'", '$socket'].every((source) => e.sources.includes(source)),
    ownerCallMode: (e) =>
      e.page === 'call' &&
      e.mode !== undefined &&
      ['connect-src', 'webrtc'].includes(e.directive) &&
      e.hosts.every((h) => h === 'server' || h === 'desktopTab'),
  };
  definition.differences.forEach((entry) =>
    assert.ok(only[entry.kind](entry), `${entry.kind} cannot be ${JSON.stringify(entry)}`),
  );
});

test('a host adds nothing but the definition, and a desktop tab nothing at all', () => {
  HOSTS.forEach((host) => assert.deepEqual(hostHeaders(host), [], host));
  for (const mode of ['off', 'relayed', 'open']) {
    assert.deepEqual(hostPolicy('desktopTab', 'app', undefined), new Map());
    assert.deepEqual(hostPolicy('web', 'call', mode), new Map());
  }
  // A server's pages connect to the server alone.
  assert.equal(
    policyText(hostPolicy('server', 'app', undefined, 'wss://dirac.example.org')),
    "connect-src 'self' blob: data: wss://dirac.example.org",
  );
});
