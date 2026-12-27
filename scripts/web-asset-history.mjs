import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { FILE_LIMIT, MiB, filesBySize, sizeProblem } from './web-dist-files.mjs';
import { parseHeaders } from '../web/deploymentHeaders.mjs';
import { verifyPublishedRelease } from './release-publication.mjs';

const HOUR = 60 * 60 * 1000;
const FILE_COUNT = 20_000;
// Raw bytes on the deployment runner. Cloudflare also enforces a per-file limit.
const TOTAL_BYTES = 8 * 1024 * MiB;
const HISTORY = 'web-asset-history.json';
const BUILD = 'web-build.json';

const targets = {
  staging: { origin: 'https://staging.dirac.chat', age: 24 * HOUR, minimum: 1, count: 256 },
  production: { origin: 'https://app.dirac.chat', age: 30 * 24 * HOUR, minimum: 3, count: 256 },
};

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const withoutSourceMapComment = (data) => Buffer.from(
  data.toString('latin1').replace(/\/[/*]# sourceMappingURL=[^\n]*\s*$/, '').trimEnd(),
  'latin1'
);
const isTime = (time) => Number.isSafeInteger(time) && time > 0;

// Preserve both Vite bundles at their original URLs. A source map shares its
// script's hash, but changes to the map itself do not change that hash.
// Dirac's own were in assets/ before they were in static/. A revert must keep
// static/ here: without it, this script refuses the inventory of a site that
// has it, and nothing can be deployed there.
const isHashedAsset = (path) =>
  /^(?:static|(?:public\/element-call\/)?assets)\/[\w.-]+-[\w-]{8}\.[a-z0-9]+$/i.test(path) &&
  !path.endsWith('.map');

const isBuild = (value) =>
  /^[0-9a-f]{40}$/.test(value?.commit) &&
  typeof value.version === 'string' &&
  value.version.length > 0 &&
  Number.isSafeInteger(value.protocol) &&
  value.protocol > 0 &&
  isTime(value.builtAt);

function validateHistory(history) {
  const { active, previous, assets } = history ?? {};
  if (
    !isTime(active?.id) ||
    !Array.isArray(previous) ||
    previous.length > 256 ||
    !assets ||
    typeof assets !== 'object' ||
    Array.isArray(assets) ||
    Object.keys(assets).length > FILE_COUNT
  ) {
    throw new Error('Invalid live asset inventory');
  }
  for (const [path, { bytes, digest } = {}] of Object.entries(assets)) {
    if (
      !isHashedAsset(path) ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > FILE_LIMIT ||
      typeof digest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(digest)
    ) {
      throw new Error(`Invalid inventory entry for ${path}`);
    }
  }
  const ids = new Set();
  for (const entry of [active, ...previous]) {
    if (
      !isTime(entry?.id) ||
      ids.has(entry.id) ||
      (entry !== active && !isTime(entry.retiredAt)) ||
      !Array.isArray(entry.paths) ||
      entry.paths.length === 0 ||
      entry.paths.length > FILE_COUNT ||
      new Set(entry.paths).size !== entry.paths.length ||
      !entry.paths.every((path) => typeof path === 'string' && Object.hasOwn(assets, path))
    ) {
      throw new Error('Invalid build in live asset inventory');
    }
    ids.add(entry.id);
  }
  return history;
}

/** How many rules Cloudflare reads in a `_headers` file; it skips the others. */
const HEADER_RULES = 100;

/**
 * Lets browsers keep the files of this build for good, as their names carry a
 * hash of their content: each by its own address, the largest first, as many
 * as there may be rules. Cloudflare sends a rule's headers also with the 404
 * of a path that has no file: with a rule for the whole folder, a browser that
 * asks while a deployment spreads would keep that for a year. Every other
 * file, also those of earlier builds, is asked about again each time.
 */
export function withKeptFiles(headers, paths) {
  const room = HEADER_RULES - parseHeaders(headers).length;
  const rules = paths
    .filter((path) => path.startsWith('static/'))
    .slice(0, Math.max(0, room))
    .map((path) => `/${path}\n  Cache-Control: public, max-age=31536000, immutable\n`);
  return `${headers.trimEnd()}\n${rules.join('')}`;
}

async function retry(operation, wait = 1000) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt === 5) throw error;
      await delay(wait * attempt);
    }
  }
}

function request(origin, path, options = {}) {
  return fetch(new URL(path, origin), {
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(90_000),
    ...options,
  });
}

async function readLiveHistory(origin) {
  return retry(async () => {
    const response = await request(origin, HISTORY);
    const type = response.headers.get('content-type');
    // Before the first deployment with an inventory, the static SPA returns
    // either a 404 or its HTML shell for this path.
    if (response.status === 404 || (response.ok && type?.startsWith('text/html'))) {
      await response.body?.cancel();
      return undefined;
    }
    if (!response.ok || !type?.startsWith('application/json')) {
      await response.body?.cancel();
      throw new Error(`Could not read the live asset inventory (HTTP ${response.status})`);
    }
    return validateHistory(await response.json());
  });
}

async function parallel(items, work) {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: Math.min(24, items.length) }, async () => {
      for (const item of queue) await work(item);
    })
  );
}

async function inventory(dir, files = filesBySize(dir)) {
  const entries = [];
  for (const { path, bytes } of files) {
    const url = path.split(sep).join('/');
    if (isHashedAsset(url)) {
      entries.push([url, { bytes, digest: sha256(await readFile(join(dir, path))) }]);
    }
  }
  return Object.fromEntries(entries);
}

/** Before production has an inventory, find the previous release's exact web artifact. */
export function previousReleaseArtifact(repository, api) {
  const releases = `repos/${repository}`;
  const previous = api(
    `${releases}/actions/workflows/release.yml/runs?event=push&status=success&per_page=1`
  ).workflow_runs[0];
  if (!previous) return undefined;
  const state = api(`${releases}/releases/tags/${encodeURIComponent(previous.head_branch)}`);
  const { run, artifact } = verifyPublishedRelease(state, { commit: previous.head_sha });
  if (run !== String(previous.id)) throw new Error('The previous release names a different run');
  const archived = api(`${releases}/actions/artifacts/${artifact}`);
  if (archived.expired) return undefined;
  const created = Date.parse(archived.created_at);
  if (
    String(archived.id) !== artifact ||
    String(archived.workflow_run?.id) !== run ||
    !isTime(created)
  ) {
    throw new Error('The previous web artifact does not belong to the previous release');
  }
  return { run, artifact, created };
}

async function seedHistory(origin, { dir, created }) {
  const response = await request(origin, '/');
  const archived = await readFile(join(dir, 'index.html'));
  const served = Buffer.from(await response.arrayBuffer());
  if (!response.ok || !archived.equals(served)) {
    console.warn('::warning::The saved release does not match the live web build. Starting a new inventory.');
    return undefined;
  }
  const assets = await inventory(dir);
  const metadata = await readFile(join(dir, BUILD), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '{}';
    throw error;
  });
  const build = JSON.parse(metadata);
  return validateHistory({
    active: { id: isBuild(build) ? build.builtAt : created, paths: Object.keys(assets).sort() },
    previous: [],
    assets,
  });
}

export async function mergeAssets({
  dir,
  origin,
  target,
  seed,
  now = Date.now(),
  maxFiles = FILE_COUNT,
  maxBytes = TOTAL_BYTES,
}) {
  const { age, minimum, count } = targets[target];
  const build = JSON.parse(await readFile(join(dir, BUILD), 'utf8'));
  if (!isBuild(build)) throw new Error('Invalid web build metadata');
  // What Cloudflare answers a path without a file with (web/wrangler.jsonc).
  await copyFile(join(dir, 'index.html'), join(dir, '404.html'));
  const files = filesBySize(dir).filter(({ path }) => path !== '_headers' && path !== '_redirects');
  const sizes = sizeProblem(files);
  if (sizes) throw new Error(sizes);
  const assets = await inventory(dir, files);
  if (Object.keys(assets).length === 0) throw new Error('The new build has no hashed assets');
  // Before the files of earlier builds come beside them.
  const kept = Object.keys(assets);
  const active = { id: build.builtAt, paths: Object.keys(assets).sort() };
  const published = await readLiveHistory(origin);
  const seedDirectory = published ? undefined : seed?.dir;
  const live = published ?? (seed && await seedHistory(origin, seed).catch((error) => {
    console.warn(`::warning::Could not seed the live asset inventory from the previous release: ${error.message}`);
    return undefined;
  }));
  const candidates = [
    ...(live && live.active.id !== active.id ? [{ ...live.active, retiredAt: now }] : []),
    ...(live?.previous ?? []).filter(({ id }) => id !== active.id),
  ];
  const previous = [];
  const downloads = [];
  const changed = new Set();
  let fileCount = files.length + 1; // The inventory is itself a deployed file.
  let totalBytes = files.reduce((total, { bytes }) => total + bytes, 0);
  if (fileCount > maxFiles || totalBytes > maxBytes) {
    throw new Error('The new build alone exceeds the deployment budget');
  }
  for (const entry of candidates) {
    if (previous.length >= minimum && now - entry.retiredAt > age) break;
    const additions = [];
    let addedBytes = 0;
    for (const path of entry.paths) {
      const file = live.assets[path];
      if (Object.hasOwn(assets, path)) {
        if (assets[path].digest !== file.digest) changed.add(path);
      } else {
        additions.push(path);
        addedBytes += file.bytes;
      }
    }
    if (
      previous.length + 1 >= count ||
      fileCount + additions.length > maxFiles ||
      totalBytes + addedBytes > maxBytes
    ) {
      // Keep a contiguous window, pruning whole builds from its old end.
      if (previous.length < minimum) {
        throw new Error('The deployment budget cannot keep the required previous builds');
      }
      console.warn('::warning::Asset retention reached its deployment budget. The oldest builds will expire early.');
      break;
    }
    previous.push(entry);
    fileCount += additions.length;
    totalBytes += addedBytes;
    for (const path of additions) {
      assets[path] = live.assets[path];
      downloads.push(path);
    }
  }

  // The same URL may only change by gaining or losing its source map comment:
  // a browser that kept the old bytes runs the same code as one that gets the new.
  await parallel([...changed], async (path) => {
    const data = await retry(async () => {
      if (seedDirectory) return readFile(join(seedDirectory, path));
      const response = await request(origin, path);
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Could not compare ${path} (HTTP ${response.status})`);
      }
      return Buffer.from(await response.arrayBuffer());
    });
    const fresh = await readFile(join(dir, path));
    if (
      sha256(data) !== live.assets[path].digest ||
      !withoutSourceMapComment(data).equals(withoutSourceMapComment(fresh))
    ) {
      throw new Error(`Hashed asset collision at ${path}`);
    }
  });
  await parallel(downloads, (path) => retry(async () => {
    let data;
    if (seedDirectory) {
      data = await readFile(join(seedDirectory, path));
    } else {
      const response = await request(origin, path);
      if (!response.ok || response.headers.get('content-type')?.startsWith('text/html')) {
        await response.body?.cancel();
        throw new Error(`Could not keep ${path} (HTTP ${response.status})`);
      }
      data = Buffer.from(await response.arrayBuffer());
    }
    if (data.length !== assets[path].bytes || sha256(data) !== assets[path].digest) {
      throw new Error(`The previous bytes for ${path} do not match the inventory`);
    }
    const destination = join(dir, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, data);
  }));
  const history = JSON.stringify({ active, previous, assets });
  const metadata = JSON.stringify({ ...build, retained: previous.map(({ id }) => id) });
  if (
    Buffer.byteLength(history) > FILE_LIMIT ||
    totalBytes + Buffer.byteLength(history) + Buffer.byteLength(metadata) > maxBytes
  ) {
    throw new Error('The asset inventory exceeds the deployment budget');
  }
  const headers = join(dir, '_headers');
  await writeFile(headers, withKeptFiles(await readFile(headers, 'utf8'), kept));
  await writeFile(join(dir, HISTORY), history);
  await writeFile(join(dir, BUILD), metadata);
  console.log(
    `Keeping ${previous.length} previous builds (${downloads.length} carried-forward files). ` +
      `Deploying ${fileCount} files, ${(totalBytes / MiB).toFixed(1)} MiB before compression.`
  );
  // A retry after a successful deploy verifies the replaced build again.
  return { id: active.id, paths: previous[0]?.paths ?? [] };
}

export async function verifyAssets(origin, { id, paths }, wait = 3000) {
  await retry(async () => {
    const response = await request(origin, BUILD);
    if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
      await response.body?.cancel();
      throw new Error(`The new build metadata is unavailable (HTTP ${response.status})`);
    }
    if ((await response.json()).builtAt !== id) throw new Error('The new build is not live yet');
    if (!response.headers.get('cache-control')?.includes('no-store')) {
      throw new Error('The new web build metadata can be cached');
    }
    // A new deployment can take a minute or two to answer everywhere.
  }, wait * 4);
  await retry(async () => {
    // A browser would keep a wrong answer for as long as the file itself.
    const response = await request(origin, `static/missing-${id}.js`, { method: 'HEAD' });
    if (response.status !== 404 || /immutable|max-age=[1-9]/.test(response.headers.get('cache-control'))) {
      throw new Error(`A missing file is answered with HTTP ${response.status}, ` +
        `Cache-Control: ${response.headers.get('cache-control')}`);
    }
  }, wait * 4);
  await parallel(paths, (path) =>
    retry(async () => {
      // Ask the server for the asset, bypassing a stale cached answer.
      const response = await request(origin, `${path}?deployment=${id}`, { method: 'HEAD' });
      const type = response.headers.get('content-type');
      // Cloudflare omits Content-Type for some assets (such as .tflite).
      if (!response.ok || type?.startsWith('text/html')) {
        throw new Error(`The previous build's ${path} is unavailable (HTTP ${response.status})`);
      }
    }, wait)
  );
  console.log(`Verified live build ${id} and ${paths.length} assets of the previous build.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , command, target, ...args] = process.argv;
  try {
    if (!Object.hasOwn(targets, target)) throw new Error('Expected staging or production');
    const { origin } = targets[target];
    if (command === 'seed' && target === 'production' && args.length === 0) {
      if (!await readLiveHistory(origin)) {
        const seed = previousReleaseArtifact(process.env.GITHUB_REPOSITORY, (path) =>
          JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8' }))
        );
        if (seed) {
          await writeFile(process.env.GITHUB_OUTPUT,
            `run=${seed.run}\nartifact=${seed.artifact}\ncreated=${seed.created}\n`, { flag: 'a' });
        }
      }
    } else if (command === 'merge' && (args.length === 2 || args.length === 4)) {
      const [dir, verification, seedDir, created] = args;
      const seed = seedDir ? { dir: seedDir, created: Number(created) } : undefined;
      const result = await mergeAssets({ dir, origin, target, seed });
      await writeFile(verification, JSON.stringify(result));
    } else if (command === 'verify' && args.length === 1) {
      await verifyAssets(origin, JSON.parse(await readFile(args[0], 'utf8')));
    } else {
      throw new Error('Expected merge <target> <dist> <verification-file> or verify <target> <verification-file>');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
