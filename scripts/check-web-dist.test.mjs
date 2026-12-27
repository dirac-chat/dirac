import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  checkWebDist,
  effectiveHeaders,
  FILE_LIMIT,
  filesBySize,
  frameProblem,
  headersProblem,
  largest,
  MiB,
  sizeProblem,
  styleOrderProblem,
} from './check-web-dist.mjs';
import { withLegacyJwt } from '../web/element-call/inject.mjs';

/** Element Call's index.html as the package has it, cut down. */
const FRAME_HTML =
  '<!doctype html><html><head><script>window.global = window;</script>' +
  '<script type="module" crossorigin src="./assets/index-DIOR1yEN.js"></script>' +
  '<link rel="stylesheet" href="./assets/index.css"></head><body></body></html>';

const LEGACY_JWT = readFileSync(
  new URL("../web/element-call/legacy-jwt.js", import.meta.url)
);

const writeFrame = (
  dir,
  html = withLegacyJwt(FRAME_HTML),
  script = LEGACY_JWT
) => {
  mkdirSync(join(dir, "public/element-call"), { recursive: true });
  writeFileSync(join(dir, "public/element-call/index.html"), html);
  rmSync(join(dir, "public/element-call/legacy-jwt.js"), {
    recursive: true,
    force: true,
  });
  writeFileSync(join(dir, "public/element-call/legacy-jwt.js"), script);
};

const dist = () => {
  const dir = mkdtempSync(join(tmpdir(), 'web-dist-'));
  mkdirSync(join(dir, 'assets/deep'), { recursive: true });
  writeFileSync(join(dir, 'index.html'), 'x'.repeat(10));
  writeFileSync(join(dir, 'assets/app.js'), 'x'.repeat(300));
  writeFileSync(join(dir, 'assets/deep/module.wasm'), 'x'.repeat(2000));
  return dir;
};

test('the limit stays under what Cloudflare Workers accepts for one file', () => {
  assert.ok(FILE_LIMIT < 25 * MiB);
  assert.equal(FILE_LIMIT, 24 * MiB);
});

test('lists every file under the directory, largest first', () => {
  const dir = dist();
  try {
    assert.deepEqual(filesBySize(dir), [
      { path: join('assets', 'deep', 'module.wasm'), bytes: 2000 },
      { path: join('assets', 'app.js'), bytes: 300 },
      { path: 'index.html', bytes: 10 },
    ]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('names each file over the limit, its size and the limit', () => {
  const files = [
    { path: 'assets/backend.wasm', bytes: 29_252_992 },
    { path: 'assets/index.js.map', bytes: 30_000_000 },
    { path: 'index.html', bytes: 10 },
  ];
  const problem = sizeProblem(files);
  assert.match(
    problem,
    /^assets\/backend\.wasm is 27\.90 MiB \(29252992 bytes\), over the 24\.00 MiB a deployed file may weigh\./
  );
  assert.match(problem, /\nassets\/index\.js\.map is 28\.61 MiB \(30000000 bytes\)/);
  assert.doesNotMatch(problem, /index\.html/);
  assert.match(problem, /Cloudflare Workers, which refuses any file over 25 MiB/);
  assert.equal(sizeProblem([{ path: 'a', bytes: FILE_LIMIT }]), undefined);
  assert.match(sizeProblem([{ path: 'a', bytes: FILE_LIMIT + 1 }]), /^a is 24\.00 MiB/);
});

test('prints the five largest files when every file passes', () => {
  const files = [7, 6, 5, 4, 3, 2, 1].map((n) => ({
    path: `f${n}`,
    bytes: n * MiB,
  }));
  const lines = largest(files).split('\n');
  assert.equal(lines[0], 'The 5 largest files (the limit is 24.00 MiB each):');
  assert.equal(lines.length, 6);
  assert.match(lines[1], /^ {2}f7 +7\.00 MiB +7340032 bytes$/);
  assert.match(lines[5], /^ {2}f3 /);
});

test('passes a build that fits and refuses unapproved inline scripts and oversized assets', () => {
  const dir = dist();
  writeFrame(dir, withLegacyJwt(FRAME_HTML.replace('<script>window.global = window;</script>', '')));
  writeFileSync(
    join(dir, '_headers'),
    readFileSync(new URL('../web/public/_headers', import.meta.url))
  );
  try {
    assert.match(checkWebDist(dir), /module\.wasm/);
    writeFileSync(join(dir, 'index.html'), '<script>void 0</script>');
    assert.throws(() => checkWebDist(dir), /index\.html has an inline script without its CSP hash/);
    writeFileSync(join(dir, 'index.html'), '');
    writeFileSync(join(dir, 'assets/huge.wasm'), '');
    truncateSync(join(dir, 'assets/huge.wasm'), FILE_LIMIT + 1);
    assert.throws(() => checkWebDist(dir), /huge\.wasm is 24\.00 MiB \(25165825 bytes\)/);
  } finally {
    rmSync(dir, { recursive: true });
  }
  assert.throws(
    () => checkWebDist(join(dir, 'gone')),
    /empty or missing: build the web client first/
  );
});

test("a build with Dirac's own calls has nothing of Element Call's", () => {
  const dir = dist();
  writeFrame(dir);
  try {
    writeFileSync(
      join(dir, '_headers'),
      readFileSync(new URL('../web/public/_headers', import.meta.url))
    );
    assert.throws(() => checkWebDist(dir, 'own'), /Element Call is in a build/);
    rmSync(join(dir, 'public'), { recursive: true });
    assert.match(checkWebDist(dir, 'own'), /wasm/);
    assert.throws(() => checkWebDist(dir, 'element'), /Element Call's index\.html is missing/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("the deployed client may not be shown in another site's frame", () => {
  const shipped = readFileSync(new URL('../web/public/_headers', import.meta.url), 'utf8');
  assert.equal(headersProblem(shipped), undefined);
  // What the deployment adds stays compatible.
  assert.equal(
    headersProblem(
      `${shipped}/assets/*\n  Cache-Control: immutable\n/*\n  X-Robots-Tag: noindex\n`
    ),
    undefined
  );
  assert.match(headersProblem(undefined), /_headers is missing/);
  assert.match(
    headersProblem("/assets/*\n  Content-Security-Policy: frame-ancestors 'none'\n"),
    /^\/ \(the client\) is sent Content-Security-Policy: \(nothing\), not frame-ancestors 'none'; script-src/m
  );
  assert.match(
    headersProblem(
      "/*\n  Content-Security-Policy: frame-ancestors 'none'\n  X-Frame-Options: DENY\n"
    ),
    /^\/login \(the client\) is sent X-Content-Type-Options: \(nothing\), not nosniff\.$/m
  );
  const dir = dist();
  try {
    writeFileSync(join(dir, '_headers'), '/assets/*\n  Cache-Control: immutable\n');
    assert.throws(() => checkWebDist(dir), /_headers is wrong/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('no window that opened the client keeps a hold of it, but the client of its own', () => {
  const shipped = readFileSync(new URL('../web/public/_headers', import.meta.url), 'utf8');
  const opener = (path) => effectiveHeaders(shipped, path).get('cross-origin-opener-policy');
  assert.equal(opener('/'), 'same-origin-allow-popups');
  assert.equal(opener('/index.html'), 'same-origin-allow-popups');
  assert.equal(opener('/sso-return.html'), undefined);
  assert.equal(opener('/sso-return'), undefined);
  assert.match(
    headersProblem(shipped.replace(/^ {2}Cross-Origin-Opener-Policy: .*\n/m, '')),
    /^\/ \(the client\) is sent Cross-Origin-Opener-Policy: \(nothing\), not same-origin-allow-popups\.$/m
  );
  assert.match(
    headersProblem(shipped.replace(/^\/sso-return\n {2}! .*\n/m, '')),
    /^\/sso-return \(the return from single sign-on\) is sent Cross-Origin-Opener-Policy: same-origin-allow-popups, not \(nothing\)\.$/m
  );
});

test('Element Call may be framed by the client alone, and nothing else may be framed', () => {
  const shipped = readFileSync(new URL('../web/public/_headers', import.meta.url), 'utf8');
  // The widget's rule replaces the frame headers every page gets; one that
  // only added its own would send both, joined, which browsers read as the
  // stricter.
  const added = shipped.replace(/^ {2}! .*\n/gm, '');
  assert.equal(
    effectiveHeaders(added, '/public/element-call/index.html').get('content-security-policy'),
    [
      effectiveHeaders(shipped, '/').get('content-security-policy'),
      effectiveHeaders(shipped, '/public/element-call/index.html').get('content-security-policy'),
    ].join(', ')
  );
  assert.match(
    headersProblem(added),
    /^\/public\/element-call\/index\.html \(Element Call\) is sent X-Frame-Options: DENY, SAMEORIGIN, not SAMEORIGIN\.$/m
  );
  // A rule that removes the headers before the one that sets them removes nothing.
  const early = `/public/element-call/*\n  ! Content-Security-Policy\n${shipped}`.replace(
    /^\/public\/element-call\/\*\n {2}! Content-Security-Policy\n {2}! X-Frame-Options\n/m,
    '/public/element-call/*\n'
  );
  assert.match(headersProblem(early), /\/public\/element-call\/ \(Element Call\)/);
  // The widget's path, with and without its slash, and only that path.
  assert.match(
    headersProblem(shipped.replace(/^\/public\/element-call\n(?: {2}.*\n)+/m, '')),
    /^\/public\/element-call \(Element Call\) is sent Content-Security-Policy: frame-ancestors 'none'/m
  );
  assert.match(
    headersProblem(shipped.replace(/^\/public\/element-call\/\*$/m, '/public/element-call*')),
    /\/public\/element-call-elsewhere\/ \(the client\) is sent Content-Security-Policy: frame-ancestors 'self'/
  );
});

test('the build copies the headers file into the deployment', () => {
  // The client is built with Vite's public folder turned off: what goes into
  // the build is listed in the copy list, so the headers file must be in it.
  const config = readFileSync(new URL('../web/vite.config.js', import.meta.url), 'utf8');
  assert.match(config, /publicDir: false/);
  assert.match(config, /src: 'public\/_headers',\s*dest: '',/);
  // And every build is checked as it is made.
  const pkg = JSON.parse(readFileSync(new URL('../web/package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts.postbuild, 'node ../scripts/check-web-dist.mjs dist');
});

test("Element Call's frame loads Dirac's script for older call services before its module", () => {
  const dir = dist();
  writeFrame(dir);
  writeFileSync(
    join(dir, '_headers'),
    readFileSync(new URL('../web/public/_headers', import.meta.url))
  );
  try {
    assert.equal(frameProblem(dir), undefined);
    // The package's index.html as it is now takes the script.
    const shipped = readFileSync(
      new URL(
        "../web/node_modules/@element-hq/element-call-embedded/dist/index.html",
        import.meta.url
      ),
      "utf8"
    );
    assert.match(
      withLegacyJwt(shipped),
      /legacy-jwt\.js"><\/script><script type="module"/
    );
    // The page read as HTML: each of these fails the build.
    const entry =
      '<script type="module" crossorigin src="./assets/index-DIOR1yEN.js"></script>';
    const tag = '<script src="./legacy-jwt.js"></script>';
    const pages = [
      [FRAME_HTML, /loads legacy-jwt\.js 0 times/],
      // Only in a comment.
      [
        FRAME_HTML.replace(entry, `<!-- ${tag} -->${entry}`),
        /loads legacy-jwt\.js 0 times/,
      ],
      // Only in a template, whose scripts never run.
      [
        FRAME_HTML.replace(entry, `<template>${tag}</template>${entry}`),
        /loads legacy-jwt\.js 0 times/,
      ],
      // A closing tag is the name and then white space, `/` or `>`: the
      // script goes on past `</scripts>`.
      [
        FRAME_HTML.replace(
          entry,
          `<script>var a = "</scripts>"; window.fetch = null;</script>${tag}${entry}`
        ),
        /before legacy-jwt\.js that loads code or names fetch/,
      ],
      // Where the browser reads both as text, they are not scripts.
      [
        FRAME_HTML.replace(entry, `<noscript>${tag}${entry}</noscript>`),
        /0 module entries/,
      ],
      [
        FRAME_HTML.replace(entry, `<iframe>${tag}${entry}</iframe>`),
        /0 module entries/,
      ],
      [
        FRAME_HTML.replace(
          entry,
          `<script>a<!--<script>${tag}${entry}</script>--></script>`
        ),
        /0 module entries/,
      ],
      // A second one, with other attributes.
      [
        withLegacyJwt(FRAME_HTML).replace(
          "<head>",
          '<head><script async src="legacy-jwt.js"></script>'
        ),
        /loads legacy-jwt\.js 2 times/,
      ],
      [
        withLegacyJwt(FRAME_HTML).replace("</body>", `${tag}</body>`),
        /scripts after its module entry/,
      ],
      // Not right before the entry.
      [
        FRAME_HTML.replace(
          entry,
          `${tag}<link rel="preload" href="./x">${entry}`
        ),
        /not load legacy-jwt\.js right before/,
      ],
      [
        FRAME_HTML.replace(
          entry,
          `${tag.replace("<script ", "<script defer ")}${entry}`
        ),
        /other than as a plain script/,
      ],
      // An SVG script loads no `src`: neither counts as the frame's.
      [
        FRAME_HTML.replace(entry, `<svg><script href="./legacy-jwt.js"></script></svg>${entry}`),
        /other than as a plain script/,
      ],
      [
        FRAME_HTML.replace(entry, `<svg>${tag}</svg>${entry}`),
        /other than as a plain script/,
      ],
      [
        withLegacyJwt(FRAME_HTML).replace(entry, `<svg>${entry}</svg>`),
        /module entry other than as a complete HTML script/,
      ],
      // A page cut off inside its entry.
      [
        withLegacyJwt(FRAME_HTML).slice(
          0,
          withLegacyJwt(FRAME_HTML).indexOf(entry) + entry.indexOf("</script>")
        ),
        /module entry other than as a complete HTML script/,
      ],
      // Code that could take fetch first.
      [
        FRAME_HTML.replace(
          "<head>",
          '<head><script src="./boot.js"></script>'
        ).replace(entry, `${tag}${entry}`),
        /before legacy-jwt\.js that loads code or names fetch/,
      ],
      [
        FRAME_HTML.replace(
          entry,
          `<script>const f = window.fetch;</script>${tag}${entry}`
        ),
        /before legacy-jwt\.js that loads code or names fetch/,
      ],
    ];
    for (const [html, problem] of pages) {
      writeFrame(dir, html);
      assert.match(frameProblem(dir), problem, html);
    }
    assert.throws(() => checkWebDist(dir), /loads code or names fetch/);
    // What a comment or a template holds is not the page's: these pass.
    for (const html of [
      withLegacyJwt(FRAME_HTML).replace(
        "<head>",
        `<head><!-- <script>window.fetch = null;</script>${tag} -->`
      ),
      withLegacyJwt(FRAME_HTML).replace(
        "<head>",
        `<head><template><script>window.fetch = null;</script>${tag}</template>`
      ),
      withLegacyJwt(FRAME_HTML).replace(
        "<head>",
        '<head><script>var a = "</SCRIPT"; </script >'
      ),
    ]) {
      writeFrame(dir, html);
      assert.equal(frameProblem(dir), undefined, html);
    }
    // The script itself: the repository's, a regular file, not empty.
    writeFrame(dir, undefined, "");
    assert.match(frameProblem(dir), /not the repository's/);
    writeFrame(dir, undefined, "// another script");
    assert.match(frameProblem(dir), /not the repository's/);
    writeFrame(dir);
    rmSync(join(dir, "public/element-call/legacy-jwt.js"));
    mkdirSync(join(dir, "public/element-call/legacy-jwt.js"));
    assert.match(frameProblem(dir), /missing from the build, or not a file/);
    rmSync(join(dir, "public/element-call/legacy-jwt.js"), { recursive: true });
    assert.match(frameProblem(dir), /missing from the build/);
  } finally {
    rmSync(dir, { recursive: true });
  }
  // An Element Call whose entry is not where the transform expects it fails
  // the build instead of losing the script.
  assert.throws(
    () => withLegacyJwt("<html><head></head></html>"),
    /0 module entries/
  );
  assert.throws(
    () =>
      withLegacyJwt(
        FRAME_HTML.replace(
          "</head>",
          '<script type="module" crossorigin src="./assets/index-x.js"></script></head>'
        )
      ),
    /2 module entries/
  );
  assert.throws(
    () =>
      withLegacyJwt(
        FRAME_HTML.replace("</head>", "<script>late()</script></head>")
      ),
    /scripts after its module entry/
  );
  assert.throws(() => withLegacyJwt(withLegacyJwt(FRAME_HTML)), /already/);
  assert.throws(
    () =>
      withLegacyJwt(
        FRAME_HTML.replace("<head>", '<head><script>fetch("/x")</script>')
      ),
    /names fetch/
  );
  // The build copies both through the transform.
  const config = readFileSync(new URL('../web/vite.config.js', import.meta.url), 'utf8');
  assert.match(config, /transform: withLegacyJwt/);
  assert.match(config, /'element-call\/legacy-jwt\.js'/);
});

test("the component library's reset comes before every style of the app's own", () => {
  const library =
    ':root {\n  --a: #fff;\n}\n.button {\n  color: red;\n}\n' +
    '.reset {\n  color: inherit;\n  font-family: inherit;\n}\n';
  const font = '@font-face{font-family:A;src:url(/a.woff2)}';
  const reset = '.button{color:red}.reset{color:inherit;font-family:inherit}';
  const own = '.match{color:#000;background-color:#ff0}';
  assert.equal(styleOrderProblem(font + reset + own, library), undefined);
  assert.match(styleOrderProblem(font + own + reset, library), /^The style \.match comes before/);
  assert.match(styleOrderProblem(own, library), /missing from the styles/);
  assert.match(styleOrderProblem(reset, ''), /not found in its stylesheet/);
});
