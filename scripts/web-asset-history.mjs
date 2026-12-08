import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { FILE_LIMIT, MiB, filesBySize, sizeProblem } from './check-web-dist.mjs';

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
const isTime = (time) => Number.isSafeInteger(time) && time > 0;

// Preserve both Vite bundles at their original URLs. A source map shares its
// script's hash, but changes to the map itself do not change that hash.
const isHashedAsset = (path) =>
  /^(?:public\/element-call\/)?assets\/[\w.-]+-[\w-]{8}\.[a-z0-9]+$/i.test(path) &&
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

export async function mergeAssets({
  dir,
  origin,
  target,
  now = Date.now(),
  maxFiles = FILE_COUNT,
  maxBytes = TOTAL_BYTES,
}) {
  const { age, minimum, count } = targets[target];
  const build = JSON.parse(await readFile(join(dir, BUILD), 'utf8'));
  if (!isBuild(build)) throw new Error('Invalid web build metadata');
  const files = filesBySize(dir).filter(({ path }) => path !== '_headers' && path !== '_redirects');
  const sizes = sizeProblem(files);
  if (sizes) throw new Error(sizes);
  const ownAssets = files.filter(({ path }) => isHashedAsset(path.split(sep).join('/')));
  if (ownAssets.length === 0) throw new Error('The new build has no hashed assets');
  const assets = Object.fromEntries(
    await Promise.all(
      ownAssets.map(async ({ path, bytes }) => [
        path.split(sep).join('/'),
        { bytes, digest: sha256(await readFile(join(dir, path))) },
      ])
    )
  );
  const active = { id: build.builtAt, paths: Object.keys(assets).sort() };
  const live = await readLiveHistory(origin);
  const candidates = [
    ...(live && live.active.id !== active.id ? [{ ...live.active, retiredAt: now }] : []),
    ...(live?.previous ?? []).filter(({ id }) => id !== active.id),
  ];
  const previous = [];
  const downloads = [];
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
        if (assets[path].digest !== file.digest) throw new Error(`Hashed asset collision at ${path}`);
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

  await parallel(downloads, (path) =>
    retry(async () => {
      const response = await request(origin, path);
      if (!response.ok || response.headers.get('content-type')?.startsWith('text/html')) {
        await response.body?.cancel();
        throw new Error(`Could not keep ${path} (HTTP ${response.status})`);
      }
      const data = Buffer.from(await response.arrayBuffer());
      if (data.length !== assets[path].bytes || sha256(data) !== assets[path].digest) {
        throw new Error(`The live bytes for ${path} do not match the inventory`);
      }
      const destination = join(dir, path);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, data);
    })
  );
  const history = JSON.stringify({ active, previous, assets });
  const metadata = JSON.stringify({ ...build, retained: previous.map(({ id }) => id) });
  if (
    Buffer.byteLength(history) > FILE_LIMIT ||
    totalBytes + Buffer.byteLength(history) + Buffer.byteLength(metadata) > maxBytes
  ) {
    throw new Error('The asset inventory exceeds the deployment budget');
  }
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
  }, wait);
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
    if (command === 'merge' && args.length === 2) {
      const [dir, verification] = args;
      const result = await mergeAssets({ dir, origin, target });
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
