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
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { frameScriptProblem } from '../web/element-call/frame-html.mjs';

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

/**
 * The rules of a Cloudflare `_headers` file, in order: each a path pattern
 * and its lines, a header to set (`[name, value]`) or one to remove
 * (`[name]`, written `! Name`), in the order they are written.
 */
export function parseHeaders(text) {
  const rules = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      rules.push({ pattern: trimmed, lines: [] });
    } else if (rules.length > 0) {
      const { lines } = rules[rules.length - 1];
      if (trimmed.startsWith('!')) lines.push([trimmed.slice(1).trim().toLowerCase()]);
      else {
        const colon = trimmed.indexOf(':');
        if (colon > 0)
          lines.push([
            trimmed.slice(0, colon).trim().toLowerCase(),
            trimmed.slice(colon + 1).trim(),
          ]);
      }
    }
  }
  return rules;
}

/** Whether a rule's pattern matches a path: a `*` matches any characters, a `:name` one segment. */
const matches = (pattern, path) => {
  const source = pattern
    .split(/(\*|:[A-Za-z]\w*)/)
    .map((part) => {
      if (part === '*') return '.*';
      if (/^:[A-Za-z]\w*$/.test(part)) return '[^/]+';
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${source}$`).test(path);
};

/**
 * The headers Cloudflare sends with a path, by lowercase name: every rule
 * whose pattern matches applies, in file order; a header set twice is sent
 * once with both values joined by a comma, and `! Name` removes what the
 * rules before it set.
 */
export function effectiveHeaders(text, path) {
  const headers = new Map();
  for (const rule of parseHeaders(text)) {
    if (!matches(rule.pattern, path)) continue;
    for (const [name, value] of rule.lines) {
      if (value === undefined) headers.delete(name);
      else headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value);
    }
  }
  return headers;
}

/** What the deployment's pages must be sent with, by path; the first entry that matches applies. */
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
      ['Content-Security-Policy', "frame-ancestors 'self'"],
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
      ['Content-Security-Policy', "frame-ancestors 'none'"],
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
