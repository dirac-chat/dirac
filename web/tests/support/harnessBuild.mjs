// Builds the harness pages (`tests/*.html`) and serves them: for the harness
// suites from memory, and for the screen comparison into a folder, as a
// program of its own that runs inside the checkout it builds, with the public
// files beside the pages:
//
//   node tests/support/harnessBuild.mjs <folder> <page>...

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { wasm } from '@rollup/plugin-wasm';
import { vanillaExtractPlugin } from '@vanilla-extract/vite-plugin';
import react from '@vitejs/plugin-react';
import { build } from 'vite';
import { compiledEmojiData } from '../../emojiDataPlugin.mjs';
import { touchHover } from '../../touchHover.mjs';
import { unappliedPatches } from './patches.mjs';

const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.woff2', 'font/woff2'],
  ['.woff', 'font/woff'],
  ['.ttf', 'font/ttf'],
  ['.ogg', 'audio/ogg'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
]);

/** Has a page that stands still (`stillPage.js`) know what it loads on demand. */
const trackedImports = () => ({
  name: 'tracked-imports',
  transform: {
    filter: { id: /\.[cm]?[jt]sx?$/, code: /\bimport\s*\(/ },
    handler(code, id) {
      const added = [];
      const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'ImportExpression') {
          added.push([node.start, '((made) => globalThis.stillPage?.load(made) ?? made)(']);
          added.push([node.end, ')']);
        }
        Object.values(node).forEach(walk);
      };
      walk(this.parse(code, { lang: id.replace(/^.*\.[cm]?/, '') }));
      if (added.length === 0) return null;
      let out = code;
      added
        .sort(([one], [other]) => other - one)
        .forEach(([at, text]) => {
          out = out.slice(0, at) + text + out.slice(at);
        });
      return { code: out, map: null };
    },
  },
});

/**
 * The switch that has settings follow the accounts works in a harness page as
 * on a dev server, for the suites that turn it on. It goes with the switch.
 */
const settingsSwitch = () => ({
  name: 'settings-switch',
  enforce: /** @type {const} */ ('pre'),
  transform: (code, id) =>
    id.endsWith('/state/preferences/store.ts')
      ? code.replace('import.meta.env?.DEV !== true', 'false')
      : undefined,
});

/**
 * Bundles the requested harness HTML pages once, as files by their name,
 * avoiding per-navigation unbundled ESM overhead and dev-server reloads.
 * `minify` makes them faster to load and slower to build; `development` takes
 * React's development build, `ownCalls` Dirac's own calls in Element Call's place.
 */
export const buildHarnesses = async (
  web,
  pages,
  { minify = false, development = false, ownCalls = false } = {}
) => {
  if (pages.length === 0) return new Map();
  // The app would have the faults that the patches mend, and its suites fail.
  const unapplied = unappliedPatches(web);
  if (unapplied.length > 0) {
    throw new Error(`Not applied in node_modules: ${unapplied.join(', ')}. Run npm ci in web/.`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(web, 'package.json'), 'utf8'));
  const built = await build({
    configFile: false,
    root: web,
    publicDir: false,
    logLevel: 'error',
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      __APP_COMMIT__: JSON.stringify(''),
      ...(development && { 'process.env.NODE_ENV': JSON.stringify('development') }),
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: [
        // The page that runs the whole app plays its transport, and none may
        // load the backend itself.
        {
          find: /^.*\/backend\/webTransport$/,
          replacement: path.join(web, 'tests/support/mockTransport.ts'),
        },
        // As in `vite.config.js`.
        ...(ownCalls ? [{ find: /^(.*\/build)\/element$/, replacement: '$1/own' }] : []),
      ],
    },
    css: { postcss: { plugins: [touchHover()] } },
    plugins: [
      settingsSwitch(),
      trackedImports(),
      compiledEmojiData(),
      vanillaExtractPlugin({ identifiers: 'debug' }),
      wasm(),
      react(),
    ],
    build: {
      write: false,
      minify: minify ? 'esbuild' : false,
      cssMinify: false,
      copyPublicDir: false,
      rolldownOptions: {
        input: pages.map((page) => path.join(web, page)),
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'folds-style',
                test: /folds[\\/]dist[\\/]style\.css$/,
                priority: 20,
              },
            ],
          },
        },
        transform: {
          inject: {
            Buffer: ['buffer', 'Buffer'],
          },
        },
      },
    },
    worker: { format: 'es' },
  });
  const files = new Map();
  for (const bundle of Array.isArray(built) ? built : [built]) {
    if (!('output' in bundle)) continue;
    for (const entry of bundle.output) {
      let source = entry.type === 'asset' ? entry.source : entry.code;
      // Ensure base design-system styles load before app overrides regardless of
      // multi-entry CSS chunk ordering.
      if (entry.fileName.endsWith('.html') && typeof source === 'string') {
        const links = [...source.matchAll(/<link\s+rel="stylesheet"[^>]*>/g)];
        const foldsLink = links.find((m) => m[0].includes('folds-style'));
        if (foldsLink && links[0] && foldsLink[0] !== links[0][0]) {
          source = source.replace(foldsLink[0], '');
          source = source.replace(links[0][0], `${foldsLink[0]}\n    ${links[0][0]}`);
        }
      }
      files.set(entry.fileName, Buffer.from(source));
    }
  }
  return files;
};

/** The content type and cache rule a file of a build is served with. */
export const headersOf = (name) => ({
  'Content-Type': CONTENT_TYPES.get(path.extname(name).toLowerCase()) ?? 'application/octet-stream',
  'Cache-Control': name.startsWith('static/') ? 'public, max-age=3600, immutable' : 'no-cache',
});

/** Finds what a page asks for among the files of `web` itself. */
export const fileOf = (web, name) =>
  [path.join(web, 'public', name), path.join(web, name)]
    .map((candidate) => path.resolve(candidate))
    .find(
      (file) => file.startsWith(web + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()
    );

/** Starts a server on 127.0.0.1; `answer` finds a file by its name for a request. */
export const listen = async (port, answer) => {
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const name = decodeURIComponent(pathname.replace(/^\/+/, ''));
    const found = answer(name, req);
    if (!found) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, found.headers);
    res.end(found.body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(undefined));
  });
  const address = server.address();
  return {
    port: typeof address === 'object' && address ? address.port : port,
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
};

/**
 * Serves the pages as static assets, with long-lived caching on hashed
 * chunks, and beside them the files of `web` they load. `developmentPages`
 * run React's development build, `ownCallPages` have Dirac's own calls.
 */
export const serveHarnesses = async (
  web,
  pages,
  port,
  developmentPages = [],
  ownCallPages = []
) => {
  const built = await Promise.all([
    buildHarnesses(web, pages),
    buildHarnesses(web, developmentPages, { development: true }),
    buildHarnesses(web, ownCallPages, { ownCalls: true }),
  ]);
  const files = new Map(built.flatMap((part) => [...part]));
  return listen(port, (name) => {
    const page = files.get(name);
    if (page) return { headers: headersOf(name), body: page };
    const file = fileOf(web, name);
    if (!file) return undefined;
    return {
      headers: { ...headersOf(name), 'Cache-Control': 'public, max-age=3600' },
      body: fs.readFileSync(file),
    };
  });
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [folder, ...pages] = process.argv.slice(2);
  const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const files = await buildHarnesses(web, pages, { minify: true });
  // The page's classic script, which the bundler leaves alone.
  const still = 'tests/support/stillPage.js';
  files.set(still, fs.readFileSync(path.join(web, still)));
  fs.cpSync(path.join(web, 'public'), folder, { recursive: true });
  for (const [name, body] of files) {
    const file = path.join(folder, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
}
