// The Content-Security-Policy the desktop and Android apps send with a page.
//
// Tauri sends `app.security.csp` from tauri.conf.json, plus what it adds for
// the page's inline content, unless `dangerousDisableAssetCspModification`
// leaves that directive alone (Tauri 2.12: tauri-utils `html.rs` and
// tauri-codegen `context.rs` at build time, tauri `manager/mod.rs` when the
// page is served):
// - every inline <script> has its SHA-256 hash added to script-src;
// - every <style> gets a nonce, and `'self'` and that nonce go into
//   style-src, which is made if the configuration has none.
//
// A nonce in style-src refuses every style that does not carry it: the <style>
// of a srcdoc frame (which inherits its parent's policy, as the players of
// link preview videos do) and the <style> elements libraries add while the
// app runs (vaul's drawers, react-colorful, react-remove-scroll).

import { createHash } from 'node:crypto';

/** A policy as a map of directive to its sources, in order. */
export function parseCsp(text) {
  const policy = new Map();
  text
    .split(';')
    .map((part) => part.trim().split(/\s+/).filter(Boolean))
    .filter((words) => words.length > 0)
    .forEach(([name, ...sources]) => {
      const directive = name.toLowerCase();
      if (!policy.has(directive)) policy.set(directive, sources);
    });
  return policy;
}

/** Whether Tauri adds to `directive` (`dangerousDisableAssetCspModification`). */
export function tauriModifies(security, directive) {
  const disabled = security?.dangerousDisableAssetCspModification ?? false;
  if (disabled === true) return false;
  if (Array.isArray(disabled)) return !disabled.includes(directive);
  return true;
}

const inline = (html, tag) =>
  Array.from(html.matchAll(new RegExp(`<${tag}(\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'gi')));

/**
 * The policy Tauri sends with `html`, for the app's `security` settings.
 * Nonces are given as `'nonce-…'`.
 */
export function tauriPagePolicy(security, html) {
  const policy = parseCsp(security?.csp ?? '');
  const add = (directive, sources) => {
    if (sources.length === 0) return;
    const now = policy.get(directive) ?? [];
    if (!now.includes("'self'")) now.push("'self'");
    sources.forEach((source) => {
      if (!now.includes(source)) now.push(source);
    });
    policy.set(directive, now);
  };
  if (tauriModifies(security, 'script-src')) {
    add(
      'script-src',
      inline(html, 'script')
        .filter(([, attributes = '']) => !/\ssrc\s*=/i.test(attributes))
        .map(([, , text]) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`)
    );
  }
  if (tauriModifies(security, 'style-src')) {
    add(
      'style-src',
      inline(html, 'style').map(() => "'nonce-…'")
    );
  }
  return policy;
}

/**
 * Why `policy` refuses a <style> element or a style attribute that carries no
 * nonce, or null when it allows both.
 */
export function inlineStyleRefusal(policy) {
  for (const own of ['style-src-elem', 'style-src-attr']) {
    const directive = [own, 'style-src', 'default-src'].find((name) => policy.has(name));
    const sources = directive ? policy.get(directive) : undefined;
    if (sources) {
      if (!sources.includes("'unsafe-inline'")) {
        return `${directive} ${sources.join(' ')} has no 'unsafe-inline'`;
      }
      const keyed = sources.find((source) => /^'(nonce|sha256|sha384|sha512)-/.test(source));
      if (keyed) return `${directive} has ${keyed}, which turns its 'unsafe-inline' off`;
    }
  }
  return null;
}
