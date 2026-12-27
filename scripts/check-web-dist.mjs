#!/usr/bin/env node
// Checks the web client's build output before it is deployed: every file must
// be under the limit Cloudflare Workers puts on one file, and the headers file
// must keep other sites from showing the client in a frame of theirs, where a
// page could trick the user into clicking in it, while the client may still
// frame Element Call from its own origin, and send the client's page so that
// no window that opened it keeps a hold of it. When all is well, prints the
// largest files, so growth shows in the build log before it fails.
//
//   node scripts/check-web-dist.mjs [directory]
//
// The directory defaults to web/dist.

import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callsOf } from '../web/callsOf.mjs';
import { frameScriptProblem, scriptElements } from '../web/element-call/frame-html.mjs';
import { effectiveHeaders } from '../web/deploymentHeaders.mjs';
import { policy, policyText, servedHeaders } from '../web/pagePolicy.mjs';

import { filesBySize, largest, sizeProblem } from './web-dist-files.mjs';

export { FILE_LIMIT, MiB, filesBySize, largest, sizeProblem } from './web-dist-files.mjs';
export { effectiveHeaders, parseHeaders } from '../web/deploymentHeaders.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** What the deployment's pages must be sent with (web/page-policy.json). */
const APP_CSP = policyText(policy('web', 'app'));
const CALL_CSP = policyText(policy('web', 'call'));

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
      ...servedHeaders('call'),
    ],
  },
  {
    // Where single sign-on in a window of its own ends: the client's page
    // keeps its hold of that window.
    what: 'the return from single sign-on',
    paths: ['/sso-return.html', '/sso-return'],
    headers: [
      ['Content-Security-Policy', APP_CSP],
      ...servedHeaders('app').map(([name, value]) => [
        name,
        name === 'Cross-Origin-Opener-Policy' ? undefined : value,
      ]),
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
      ...servedHeaders('app'),
    ],
  },
];

/**
 * Why a Cloudflare `_headers` file does not send each path what it must be
 * sent with (each header exactly so, nothing joined to it, and none where it
 * must not be sent), or nothing when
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
            `not ${value ?? '(nothing)'}.`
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
function scriptPolicyProblem(directory, calls) {
  for (const [file, policy] of [
    ['index.html', APP_CSP],
    ...(calls === 'element' ? [['public/element-call/index.html', CALL_CSP]] : []),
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

/** The rules of a stylesheet that are not inside another: selector and place. */
const selectorsOf = (css) =>
  [...css.matchAll(/([^{}]+)\{/g)].map((match) => ({ selector: match[1], at: match.index }));

const classesIn = (selector) =>
  [...selector.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((match) => match[1]);

/**
 * Why a built stylesheet has its rules in the wrong order, or nothing: the
 * component library's reset, which lets an element inherit its text color,
 * must come before every style of the app's own. After one, it takes back
 * what that style set, such as the black text of a highlighted search match.
 * web/src/boot.ts imports the base styles for that.
 */
export function styleOrderProblem(css, library) {
  const reset = library.match(/\.([\w-]+)\s*\{\s*color:\s*inherit;\s*font-family:\s*inherit/)?.[1];
  if (!reset) return "The component library's reset was not found in its stylesheet.";
  const ofLibrary = new Set(selectorsOf(library).flatMap(({ selector }) => classesIn(selector)));
  const rules = selectorsOf(css);
  const resetAt = rules.find(({ selector }) => selector.trim() === `.${reset}`)?.at;
  if (resetAt === undefined) return "The component library's reset is missing from the styles.";
  const early = rules.find(
    ({ selector, at }) => at < resetAt && classesIn(selector).some((name) => !ofLibrary.has(name))
  );
  return early
    ? `The style ${early.selector.trim()} comes before the component library's reset, which ` +
        'overrides it: web/src/boot.ts must import the base styles.'
    : undefined;
}

/** `calls` says whose calls the build has: with Dirac's own, nothing of Element Call's is in it. */
export function checkWebDist(directory = join(repoRoot, 'web/dist'), calls = callsOf()) {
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
  const frameError =
    calls === 'element'
      ? frameProblem(directory)
      : existsSync(join(directory, 'public/element-call')) &&
        "Element Call is in a build with Dirac's own calls.";
  if (frameError) throw new Error(frameError);
  const scriptError = scriptPolicyProblem(directory, calls);
  if (scriptError) throw new Error(scriptError);
  // The page links its entry's styles; a chunk's are added after them.
  const linked = readFileSync(join(directory, 'index.html'), 'utf8');
  const styles = files
    .filter(({ path }) => dirname(path) === 'assets' && path.endsWith('.css'))
    .map(({ path }) => ({ path, first: linked.includes(`assets/${basename(path)}"`) }))
    .sort((a, b) => Number(b.first) - Number(a.first));
  if (styles.length > 0) {
    const library = readFileSync(join(repoRoot, 'web/folds/dist/style.css'), 'utf8');
    const css = styles.map(({ path }) => readFileSync(join(directory, path), 'utf8')).join('\n');
    const orderError = styleOrderProblem(css, library);
    if (orderError) throw new Error(orderError);
  }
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
