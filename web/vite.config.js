import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { wasm } from '@rollup/plugin-wasm';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { vanillaExtractPlugin } from '@vanilla-extract/vite-plugin';
import { VitePWA } from 'vite-plugin-pwa';
import { execFileSync } from 'node:child_process';
import fs from 'fs';
import path from 'path';
import buildConfig from './build.config.ts';
import { withLegacyJwt } from './element-call/inject.mjs';
import { callsOf } from './callsOf.mjs';
import { effectiveHeaders } from './deploymentHeaders.mjs';
import { PROTOCOL_VERSION } from './src/backend/protocol.gen.ts';
import { compiledEmojiData } from './emojiDataPlugin.mjs';
import { touchHover } from './touchHover.mjs';
import { licenses } from './licenses/plugin.mjs';

// Element Call's files, for a build that has its calls.
const elementCallFiles = [
  // Element Call, without its source maps (they would only add to the
  // deployment), and with our config.json beside its index.html: it pins
  // the call signaling to compatibility mode, which every homeserver takes.
  {
    src: [
      'node_modules/@element-hq/element-call-embedded/dist/**/*',
      '!node_modules/@element-hq/element-call-embedded/dist/**/*.map',
      '!node_modules/@element-hq/element-call-embedded/dist/index.html',
    ],
    dest: 'public/element-call',
    rename: { stripBase: 4 },
  },
  // Its index.html with Dirac's script for older call services before its
  // module entry (element-call/inject.mjs), and the script beside it.
  {
    src: 'node_modules/@element-hq/element-call-embedded/dist/index.html',
    dest: 'public/element-call',
    rename: { stripBase: true },
    transform: withLegacyJwt,
  },
  {
    src: ['element-call/config.json', 'element-call/legacy-jwt.js'],
    dest: 'public/element-call',
    rename: { stripBase: true },
  },
];

// Each target keeps its path below the matched base: `stripBase` drops the
// leading directories so the files land where the app asks for them.
const copyFiles = {
  targets: [
    ...(callsOf() === 'element' ? elementCallFiles : []),
    {
      src: 'node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs',
      dest: '',
      rename: { stripBase: true, name: 'pdf.worker.min.js' },
    },
    // Files the pdf.js worker fetches on demand (src/app/plugins/pdfjs-dist.ts):
    // the JPEG 2000, JBIG2 and color management decoders, the CMYK profile, the
    // CJK character maps and the 14 standard fonts. The QuickJS files are left
    // out: they only serve PDF scripting, which the app does not enable.
    {
      src: [
        'node_modules/pdfjs-dist/wasm/{openjpeg,jbig2}.wasm',
        'node_modules/pdfjs-dist/wasm/qcms_bg.wasm',
        'node_modules/pdfjs-dist/wasm/LICENSE_{,PDFJS_}{OPENJPEG,JBIG2,QCMS}',
      ],
      dest: 'pdfjs/wasm',
      rename: { stripBase: true },
    },
    {
      src: 'node_modules/pdfjs-dist/{cmaps,iccs,standard_fonts}/*',
      dest: 'pdfjs',
      rename: { stripBase: 2 },
    },
    {
      src: 'folds/LICENSE-phosphor',
      dest: '',
    },
    {
      src: 'config.json',
      dest: '',
    },
    {
      src: 'public/manifest.json',
      dest: '',
      rename: { stripBase: true },
    },
    {
      // Where single sign-on in a window of its own comes back (Add Account).
      src: 'public/sso-return.*',
      dest: '',
      rename: { stripBase: true },
    },
    // The terms of use, the account deletion page and the licenses, static
    // pages that the app links to, with their stylesheets and the logo. The
    // licenses' list is written by licenses/plugin.mjs.
    {
      src: 'public/legal/*.html',
      dest: '',
      rename: { stripBase: true },
    },
    {
      src: [
        'public/legal/{page,licenses}.css',
        'public/legal/licenses.js',
        'public/res/svg/dirac.svg',
        'public/res/svg/dirac-icon.svg',
      ],
      dest: 'legal',
      rename: { stripBase: true },
    },
    // The headers Cloudflare sends with the deployed client.
    {
      src: 'public/_headers',
      dest: '',
      rename: { stripBase: true },
    },
    {
      src: 'public/res/android/*',
      dest: 'public/android',
      rename: { stripBase: true },
    },
  ],
};

const webPackageJsonPath = new URL('./package.json', import.meta.url);
const webPackageVersion = JSON.parse(fs.readFileSync(webPackageJsonPath, 'utf8')).version;
// Builds can override the version supplied by package.json.
const appVersion = process.env.DIRAC_APP_VERSION || webPackageVersion;

function getBuildCommit() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: new URL('.', webPackageJsonPath),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

const buildCommit = getBuildCommit();
// When this build was made. Tabs of different builds can be open at once;
// the backend workers of the older one stop for the newer (see
// `src/backend/worker.ts`).
// Read as `import.meta.env.VITE_BUILD_TIME`, which the dev server also
// fills in for workers; a `define` reaches only pages there.
const builtAt = Date.now();
process.env.VITE_BUILD_TIME = String(builtAt);

// Tauri sets TAURI_ENV_PLATFORM for the commands it runs to build the
// desktop and mobile apps, which run the backend natively: their bundle
// leaves out the web host's workers and WebAssembly.
const appBuild = !!process.env.TAURI_ENV_PLATFORM;
const mobileBuild = ['android', 'ios'].includes(process.env.TAURI_ENV_PLATFORM ?? '');

// Names the build to the pages that are open: a site's, a Dirac server's and
// the desktop app's browser tabs, which so know that an update brought
// another page (`src/app/state/appRestart.ts`, `webUpdate.ts`).
function webBuildMetadata() {
  return {
    name: 'dirac-web-build',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'web-build.json',
        source: JSON.stringify({
          commit: buildCommit,
          version: appVersion,
          protocol: PROTOCOL_VERSION,
          builtAt,
          retained: [],
        }),
      });
    },
  };
}

// Dev/preview only: accepts `__diracPerf.save(label)` uploads from the in-app perf
// probe and writes them to perf/dumps/. The dump format carries no message content.
function perfDumpEndpoint() {
  const handler = (req, res, next) => {
    if (!req.url?.startsWith('/__perf/dump')) {
      next();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const label = (new URL(req.url, 'http://x').searchParams.get('label') || 'dump').replace(
        /[^a-zA-Z0-9_-]/g,
        '_'
      );
      const dir = path.resolve('perf/dumps');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(
        dir,
        `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}.json`
      );
      fs.writeFileSync(file, Buffer.concat(chunks));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ file: path.relative(path.resolve(), file) }));
    });
  };
  return {
    name: 'vite-plugin-perf-dump',
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    },
  };
}

// Exercise the deployed policy when previewing a production bundle. The Vite
// development server injects its own bootstrap and keeps its development policy.
const deploymentHeaders = () => ({
  name: 'dirac-deployment-headers',
  configurePreviewServer(server) {
    const config = server.config;
    const headersFile = path.resolve(config.root, config.build.outDir, '_headers');
    const headers = fs.readFileSync(headersFile, 'utf8');
    server.middlewares.use((request, response, next) => {
      const { pathname } = new URL(request.url, 'http://localhost');
      effectiveHeaders(headers, pathname).forEach((value, name) => response.setHeader(name, value));
      next();
    });
  },
});

const licenseList = licenses();

export default defineConfig(({ mode }) => ({
  appType: 'spa',
  // `vite build --mode profiling`: production build with the React profiling
  // bundle, so the perf probe's Profiler commits work at production speed.
  resolve: {
    // folds is linked from ./folds and has React of its own among its dev
    // dependencies; the app must use one React.
    dedupe: ['react', 'react-dom'],
    alias: [
      // The backend's web host, built from backend/host-web into backend-pkg.
      { find: /^dirac-host-web$/, replacement: path.resolve('backend-pkg/dirac_host_web.js') },
      // Its search index, from backend/index-web, which runs in a worker of
      // its own.
      { find: /^dirac-index-web$/, replacement: path.resolve('backend-pkg/dirac_index_web.js') },
      ...(appBuild
        ? [
            {
              find: /^.*\/backend\/webTransport$/,
              replacement: path.resolve('src/backend/webTransport.app.ts'),
            },
          ]
        : []),
      // Whose calls the build has (src/app/features/call/build/types.ts).
      ...(callsOf() === 'own' ? [{ find: /^(.*\/build)\/element$/, replacement: '$1/own' }] : []),
      ...(mode === 'profiling'
        ? [
            { find: /^react-dom$/, replacement: 'react-dom/profiling' },
            { find: /^react-dom\/client$/, replacement: 'react-dom/profiling' },
          ]
        : []),
    ],
  },
  css: { postcss: { plugins: [touchHover()] } },
  publicDir: false,
  base: buildConfig.base,
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __APP_COMMIT__: JSON.stringify(buildCommit),
  },
  server: {
    port: 8080,
    host: true,
    fs: {
      // Allow serving files from one level up to the project root
      allow: ['..'],
    },
  },
  preview: {
    allowedHosts: ['localhost', '127.0.0.1'],
  },
  plugins: [
    compiledEmojiData(),
    deploymentHeaders(),
    ...(!mobileBuild ? [webBuildMetadata()] : []),
    perfDumpEndpoint(),
    viteStaticCopy(copyFiles),
    vanillaExtractPlugin(),
    wasm(),
    react(),
    licenseList.page(),
    VitePWA({
      srcDir: 'src',
      filename: 'sw.ts',
      strategies: 'injectManifest',
      injectRegister: false,
      manifest: false,
      injectManifest: {
        injectionPoint: undefined,
        rollupFormat: 'iife',
      },
      devOptions: {
        enabled: true,
        type: 'module',
      },
    }),
  ],
  optimizeDeps: {
    // Without this, every HTML file below this directory is an entry, also that
    // of another checkout kept there, whose packages then get mixed with ours.
    entries: ['index.html', 'tests/*.html'],
    // Found late, inside a worker and in generated styles. Naming them here
    // keeps the dev server from reloading the page when they are first used.
    include: [
      'gifuct-js',
      'wasm-webp/dist/esm/webp-wasm.js',
      'libheif-js/libheif-wasm/libheif-bundle.mjs',
      '@vanilla-extract/recipes/createRuntimeFn',
    ],
    // Some dependencies expect Node's `global` and `Buffer`.
    rolldownOptions: {
      transform: {
        define: {
          global: 'globalThis',
        },
        inject: {
          Buffer: ['buffer', 'Buffer'],
        },
      },
    },
  },
  build: {
    outDir: 'dist',
    // Not `assets`: a browser may have kept the client's page for a year under
    // the address of a file there that a deployment did not have yet.
    assetsDir: 'static',
    sourcemap: mode === 'profiling' || process.env.DIRAC_SOURCEMAP === '1',
    // Keep function names readable in profiler attribution for profiling builds.
    minify: mode === 'profiling' ? false : 'esbuild',
    copyPublicDir: false,
    rolldownOptions: {
      transform: {
        inject: {
          Buffer: ['buffer', 'Buffer'],
        },
      },
    },
  },
  worker: {
    format: 'es',
    plugins: () => [licenseList.worker()],
  },
}));
