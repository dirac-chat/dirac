#!/usr/bin/env node
// Checks the web client's build output before it is deployed: every file must
// be under the limit Cloudflare Workers puts on one file, and the headers file
// must keep other sites from showing the client in a frame of theirs, where a
// page could trick the user into clicking in it, while the client may still
// frame Element Call from its own origin. When all is well, prints the
// largest files, so growth shows in the build log before it fails.
//
//   node scripts/check-web-dist.mjs [directory]
//
// The directory defaults to web/dist.

import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { frameScriptProblem, scriptElements } from '../web/element-call/frame-html.mjs';
import { effectiveHeaders } from '../web/deploymentHeaders.mjs';

export { effectiveHeaders, parseHeaders } from '../web/deploymentHeaders.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const MiB = 1024 * 1024;

/**
 * The most one deployed file may weigh. Cloudflare Workers refuses any file
 * over 25 MiB; the check stops a little before that, so a file that grows is
 * caught by the build and not by a failed deployment.
 */
export const FILE_LIMIT = 24 * MiB;

const mib = (bytes) => `${(bytes / MiB).toFixed(2)} MiB`;

/** Every file under a directory, as { path, bytes }, largest first. */
export function filesBySize(directory) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile())
        files.push({ path: relative(directory, path), bytes: statSync(path).size });
    }
  };
  walk(directory);
  return files.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
}

/** Why the files are refused, or nothing when they may all be deployed. */
export function sizeProblem(files, limit = FILE_LIMIT) {
  const over = files.filter((file) => file.bytes > limit);
  if (over.length === 0) return undefined;
  return [
    ...over.map(
      (file) =>
        `${file.path} is ${mib(file.bytes)} (${file.bytes} bytes), over the ${mib(limit)} ` +
        `a deployed file may weigh.`
    ),
    'The web client is deployed to Cloudflare Workers, which refuses any file over 25 MiB, ' +
      'so this build could not be deployed. Find what grew before raising the limit.',
  ].join('\n');
}

/** The largest files and their sizes, for the build log. */
export function largest(files, count = 5, limit = FILE_LIMIT) {
  const width = Math.max(...files.slice(0, count).map((file) => file.path.length));
  return [
    `The ${Math.min(count, files.length)} largest files (the limit is ${mib(limit)} each):`,
    ...files.slice(0, count).map((file) => {
      const bytes = `${file.bytes} bytes`;
      return `  ${file.path.padEnd(width)}  ${mib(file.bytes).padStart(10)}  ${bytes.padStart(15)}`;
    }),
  ].join('\n');
}

/** What the deployment's pages must be sent with, by path; the first entry that matches applies. */
const APP_CSP =
  "frame-ancestors 'none'; script-src 'self' 'wasm-unsafe-eval' 'sha256-B+iDkjtToTdGUxd7UWZ2Ic1mDvZV7o0bsft1RAr3Rak=' 'sha256-c54rAv+YBnGOfJbw28KMTTwOQOYVVhSuHg7OabD/p7Q=' 'sha256-nvZn5eML/K3WF6bAjJswiW3HZxWz/07zwN8qI7KGFUU='; worker-src 'self'; frame-src 'self' https://www.youtube-nocookie.com; object-src 'none'; base-uri 'self'";
const CALL_CSP =
  "frame-ancestors 'self'; script-src 'self' 'wasm-unsafe-eval' 'sha256-pQY0fuQAnnVQH5nQfjo80rzGkQzeN3JeAtAJ+1KcD4k=' 'sha256-3042zLa3JXvrJe/2n8P/XpIKwqBdNTu7fwbLZUNrzZQ='; worker-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'self'";

export const REQUIRED_HEADERS = [
  {
    // Element Call, framed by the client from its own origin, by no one else.
    what: 'Element Call',
    paths: [
      '/public/element-call',
      '/public/element-call/',
      '/public/element-call/index.html',
      '/public/element-call/assets/index.js',
    ],
    headers: [
      ['Content-Security-Policy', CALL_CSP],
      ['X-Frame-Options', 'SAMEORIGIN'],
      ['X-Content-Type-Options', 'nosniff'],
    ],
  },
  {
    // Every other page, which no page may frame.
    what: 'the client',
    paths: [
      '/',
      '/index.html',
      '/login',
      '/home/!room:example.org',
      '/assets/index.js',
      '/public/element-call-elsewhere/',
      '/sw.js',
    ],
    headers: [
      ['Content-Security-Policy', APP_CSP],
      ['X-Frame-Options', 'DENY'],
      ['X-Content-Type-Options', 'nosniff'],
    ],
  },
];

/**
 * Why a Cloudflare `_headers` file does not send each path what it must be
 * sent with (each header exactly so, nothing joined to it), or nothing when
 * it does.
 */
export function headersProblem(text) {
  if (text === undefined) return '_headers is missing: it comes from web/public/_headers.';
  const problems = REQUIRED_HEADERS.flatMap(({ what, paths, headers }) =>
    paths.flatMap((path) => {
      const sent = effectiveHeaders(text, path);
      return headers
        .filter(([name, value]) => sent.get(name.toLowerCase()) !== value)
        .map(
          ([name, value]) =>
            `${path} (${what}) is sent ${name}: ${sent.get(name.toLowerCase()) ?? '(nothing)'}, ` +
            `not ${value}.`
        );
    })
  );
  return problems.length === 0 ? undefined : `_headers is wrong:\n${problems.join('\n')}`;
}

/**
 * Why Element Call's frame in the build is wrong, or nothing: its index.html
 * must load Dirac's script for older call services (legacy-jwt.js, beside
 * it) right before Element Call's module entry, once, and the script must be
 * there (web/element-call/inject.mjs).
 */
/**
 * What is wrong with Element Call's frame in a build, or undefined: Dirac's
 * script must be a regular file with the repository's content, and the
 * frame's index.html, read as HTML, must load it once as a plain script right
 * before Element Call's module entry, with nothing before it that loads code
 * or names `fetch` (web/element-call/frame-html.mjs).
 */
export function frameProblem(
  directory,
  source = join(repoRoot, "web/element-call/legacy-jwt.js")
) {
  const frame = join(directory, "public/element-call");
  const index = join(frame, "index.html");
  if (!existsSync(index))
    return "Element Call's index.html is missing from the build.";
  const script = join(frame, "legacy-jwt.js");
  if (!existsSync(script) || !lstatSync(script).isFile())
    return "Element Call's legacy-jwt.js is missing from the build, or not a file.";
  const built = readFileSync(script);
  if (built.length === 0 || !built.equals(readFileSync(source)))
    return "Element Call's legacy-jwt.js in the build is not the repository's web/element-call/legacy-jwt.js.";
  const problem = frameScriptProblem(readFileSync(index, "utf8"), true);
  return problem ? `${problem}.` : undefined;
}

/** Check the inline script bytes delivered by the build, after HTML rewriting. */
function scriptPolicyProblem(directory) {
  for (const [file, policy] of [
    ['index.html', APP_CSP],
    ['public/element-call/index.html', CALL_CSP],
  ]) {
    const scriptPolicy = policy.split('; ').find((directive) => directive.startsWith('script-src '));
    const sources = scriptPolicy.split(' ');
    const scripts = scriptElements(readFileSync(join(directory, file), 'utf8'));
    for (const { attributes, text } of scripts) {
      if ('src' in attributes || !text.trim()) continue;
      const digest = createHash('sha256').update(text.replace(/\r\n?/g, '\n')).digest('base64');
      const hash = `'sha256-${digest}'`;
      if (!sources.includes(hash)) return `${file} has an inline script without its CSP hash: ${hash}`;
    }
  }
  return undefined;
}

export function checkWebDist(directory = join(repoRoot, 'web/dist')) {
  const files = existsSync(directory) ? filesBySize(directory) : [];
  if (files.length === 0)
    throw new Error(`${directory} is empty or missing: build the web client first`);
  const problem = sizeProblem(files);
  if (problem) throw new Error(problem);
  const headers = join(directory, '_headers');
  const headersError = headersProblem(
    existsSync(headers) ? readFileSync(headers, 'utf8') : undefined
  );
  if (headersError) throw new Error(headersError);
  const frameError = frameProblem(directory);
  if (frameError) throw new Error(frameError);
  const scriptError = scriptPolicyProblem(directory);
  if (scriptError) throw new Error(scriptError);
  return largest(files);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(checkWebDist(process.argv[2] ? resolve(process.argv[2]) : undefined));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
