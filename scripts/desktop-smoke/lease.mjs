// How a desktop job is known to the fixture (desktop-smoke.yml). Each job makes a key of its
// own and uploads only its SHA-256, which the fixture's job collects from the run. What the
// jobs hand to each other is then the fixture's address and these sums.
//
//   node scripts/desktop-smoke/lease.mjs key <key file> <file for its SHA-256>
//   node scripts/desktop-smoke/lease.mjs collect <folder>
//   node scripts/desktop-smoke/lease.mjs join <lease file> <key file>
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { zipEntries } from '../check-android-apk.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** Whether a request's Authorization header holds the key of the job `lane`, whose sum is in `folder`. */
export function hasKey(folder, lane, authorization) {
  const file = join(folder, lane);
  if (!existsSync(file) || !authorization?.startsWith('Bearer ')) return false;
  return readFileSync(file, 'utf8') === sha256(authorization.slice('Bearer '.length));
}

/** Makes a key and the file with its sum, the only one of the two that is uploaded. */
export function makeKey(keyFile, sumFile) {
  const key = randomBytes(24).toString('hex');
  writeFileSync(keyFile, key, { mode: 0o600 });
  mkdirSync(dirname(sumFile), { recursive: true });
  writeFileSync(sumFile, sha256(key));
}

/** Adds the job's own key to the lease the fixture published, for the suite. */
export function joinLease(leaseFile, keyFile) {
  const { url } = JSON.parse(readFileSync(leaseFile, 'utf8'));
  writeFileSync(leaseFile, JSON.stringify({ url, lease: readFileSync(keyFile, 'utf8') }), { mode: 0o600 });
}

/** Waits for the sums of the jobs `lanes` in this run's artifacts and keeps them in `folder`. */
export async function collectKeys(folder, lanes, { api, repository, run, attempt, wait = 15_000 }) {
  mkdirSync(folder, { recursive: true });
  const missing = new Set(lanes);
  for (;;) {
    for (const lane of missing) {
      try {
        const actions = `repos/${repository}/actions`;
        const name = `desktop-smoke-key-${lane}-${attempt}`;
        const [artifact] = JSON.parse(api(`${actions}/runs/${run}/artifacts?name=${name}`)).artifacts;
        if (!artifact) continue;
        const sum = zipEntries(api(`${actions}/artifacts/${artifact.id}/zip`)).read(`${lane}.sha256`)?.toString('utf8');
        if (!/^[0-9a-f]{64}$/.test(sum)) throw new Error('not a SHA-256');
        writeFileSync(join(folder, lane), sum);
        missing.delete(lane);
        console.log(`the fixture knows the ${lane} job`);
      } catch (error) {
        console.log(`the key of the ${lane} job could not be read yet: ${error.message.split('\n')[0]}`);
      }
    }
    if (missing.size === 0) return;
    await delay(wait);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, first, second] = process.argv.slice(2);
  if (command === 'key' && second) makeKey(first, second);
  else if (command === 'join' && second) joinLease(first, second);
  else if (command === 'collect' && first) {
    await collectKeys(first, process.env.SMOKE_LANES.split(','), {
      api: (path) => execFileSync('gh', ['api', path], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 }),
      repository: process.env.GITHUB_REPOSITORY,
      run: process.env.GITHUB_RUN_ID,
      attempt: process.env.GITHUB_RUN_ATTEMPT,
    });
  } else {
    console.error('Expected key <key file> <sum file>, collect <folder> or join <lease file> <key file>');
    process.exit(1);
  }
}
