// File limits shared by the build and deploy jobs. The production deploy
// consumes built artifacts and has no installed repository dependencies.
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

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
