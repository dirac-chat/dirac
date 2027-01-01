#!/usr/bin/env node
// Has processes end with the one that started them, also where that one is killed and can do nothing
// more about it: a process of its own (this file) is told of them over a pipe, which the system closes
// when its other end is gone, and then kills what is left of them.

import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);

const watch = () => {
  const left = new Set();
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const pid = Number(line.slice(1));
    if (!Number.isInteger(pid) || pid <= 1) return;
    if (line.startsWith('+')) left.add(pid);
    else left.delete(pid);
  });
  lines.on('close', () => {
    left.forEach((pid) => {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // It has ended by itself.
      }
    });
    process.exit(0);
  });
  // What ends all of a terminal ends this only once its parent is gone.
  ['SIGHUP', 'SIGINT', 'SIGTERM'].forEach((signal) => process.on(signal, () => {}));
};

/** What ties a child process to this one; it forgets those that have ended. */
export const endsWithUs = () => {
  const watcher = spawn(process.execPath, [self], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  watcher.stdin.on('error', () => {});
  watcher.unref();
  /** @type {any} */ (watcher.stdin).unref?.();
  return (child) => {
    if (!child.pid) return child;
    watcher.stdin.write(`+${child.pid}\n`);
    child.once('exit', () => watcher.stdin.write(`-${child.pid}\n`));
    return child;
  };
};

if (process.argv[1] && resolve(process.argv[1]) === self) watch();
