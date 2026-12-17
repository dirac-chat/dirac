#!/usr/bin/env node
// Runs a build command and runs it again, after a pause, when it failed
// because a package repository or the network failed it: Maven Central
// answering 429 Too Many Requests while Gradle resolved its plugins once
// failed an Android build that a rerun then passed. Any other failure fails
// at once, with the command's own exit code; a retry runs the whole command
// again, so it checks everything the first run would have.
//
//   node scripts/retry-on-network.mjs [--attempts N] [--pause SECONDS] -- <command> [args...]
//
// The pause doubles with each attempt, from SECONDS up to ten minutes. The
// defaults wait 60, 120, 240, 480 and 600 s between six attempts: Maven
// Central once answered 429 for more than seven minutes, through all three
// attempts of a minute and two apart, and a rerun 40 minutes later passed.

import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** What a transient failure of a repository or the network prints (Gradle, Maven, cargo, npm). */
export const transientFailures = [
  /Received status code (?:408|429|5\d\d) from server/,
  /\b(?:429 Too Many Requests|502 Bad Gateway|503 Service Unavailable|504 Gateway Time-?out)\b/,
  /\b(?:Connect|Read|Connection) timed out\b/,
  /\bConnection reset(?: by peer)?\b/,
  /Remote host terminated the handshake/,
  /Temporary failure in name resolution|UnknownHostException|Could not resolve host/,
];

/** How much of the end of the output is searched: the failure is what a build prints last. */
export const TAIL = 256 * 1024;

/** Whether `output` (the end of a failed run's output) shows a transient network failure. */
export const isTransientFailure = (output) => transientFailures.some((pattern) => pattern.test(output));

/** The longest pause between two attempts, in seconds. */
export const MAX_PAUSE = 600;

/** The seconds to wait after failed attempt `attempt` (from 1), with `pause` the first wait. */
export const pauseAfter = (attempt, pause) => Math.min(pause * 2 ** (attempt - 1), Math.max(pause, MAX_PAUSE));

/** The options and the command of the command line `args`. */
export function parseArgs(args) {
  const split = args.indexOf('--');
  if (split < 0 || split === args.length - 1) throw new Error('usage: retry-on-network.mjs [--attempts N] [--pause SECONDS] -- <command> [args...]');
  const options = { attempts: 6, pause: 60 };
  const own = args.slice(0, split);
  for (let i = 0; i < own.length; i += 2) {
    const name = own[i].replace(/^--/, '');
    const value = own[i + 1];
    if (!(name in options) || !/^\d+$/.test(value ?? '')) throw new Error(`not an option: ${own.slice(i, i + 2).join(' ')}`);
    options[name] = Number(value);
  }
  if (options.attempts < 1) throw new Error('--attempts must be at least 1');
  return { ...options, command: args[split + 1], args: args.slice(split + 2) };
}

/** Runs `command` once, passing its output on to `out` and `err`: its exit code and the end of its output. */
function runOnce(command, args, out, err) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { stdio: ['inherit', 'pipe', 'pipe'] });
    let tail = '';
    const keep = (sink) => (chunk) => {
      sink.write(chunk);
      tail = (tail + chunk.toString('utf8')).slice(-TAIL);
    };
    child.stdout.on('data', keep(out));
    child.stderr.on('data', keep(err));
    child.on('error', fail);
    child.on('close', (code, signal) => done({ code: code ?? (signal ? 1 : 0), signal, tail }));
  });
}

/** Runs the command up to `attempts` times; resolves to its last exit code. */
export async function run(
  { attempts, pause, command, args },
  {
    sleep = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000)),
    out = process.stdout,
    err = process.stderr,
    log = console.log,
    exec = runOnce,
  } = {}
) {
  for (let attempt = 1; ; attempt += 1) {
    const { code, signal, tail } = await exec(command, args, out, err);
    if (code === 0) return 0;
    if (signal || attempt >= attempts || !isTransientFailure(tail)) return code;
    const wait = pauseAfter(attempt, pause);
    log(`::warning::${command} failed on a repository or network error (attempt ${attempt} of ${attempts}); running it again in ${wait} s`);
    await sleep(wait);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await run(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`retry-on-network: ${error.message}`);
    process.exitCode = 1;
  }
}
