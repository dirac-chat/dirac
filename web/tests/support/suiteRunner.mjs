// Runs suites, several at once, and tells what became of them:
// `harness-suites.mjs` and `live-suites.mjs`, whose arguments these are:
//
//   [suite...]          only these (names apart by spaces or commas)
//   --part 3/12         the third of twelve parts that take about as long as
//                       each other (`suiteParts.mjs`), for several machines
//   --repeat 10         every suite ten times, spread over the parts as well
//   --again             a suite that failed runs once more, by itself, after
//                       the others, and counts as passed when it passes then;
//                       it is named, and a repeated suite is not run again
//   --results <folder>  leaves there what became of every suite
//                       (`results.json`), and the output and pictures of those
//                       that failed

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { namesIn, readPart, secondsOf, shareOut } from './suiteParts.mjs';

export const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** The arguments; ends the program when one is wrong. `known` is every suite's name. */
export const readArguments = (known) => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      part: { type: 'string', default: '1/1' },
      repeat: { type: 'string', default: '1' },
      again: { type: 'boolean', default: false },
      results: { type: 'string' },
    },
  });
  const asked = namesIn(positionals);
  const unknown = asked.filter((name) => !known.includes(name));
  if (unknown.length > 0) {
    console.error(`Not a suite here: ${unknown.join(', ')}`);
    process.exit(2);
  }
  const repeat = Number(values.repeat);
  if (!Number.isInteger(repeat) || repeat < 1) {
    console.error(`Not a number of times: ${values.repeat}`);
    process.exit(2);
  }
  return {
    ...readPart(values.part),
    asked,
    repeat,
    again: values.again,
    results: values.results && path.resolve(values.results),
  };
};

const windows = process.platform === 'win32';
const signal = (child, name) => {
  try {
    process.kill(-child.pid, name);
  } catch {
    child.kill(name);
  }
};
/** Ends a program started with `detached`, and everything it started. */
export const stop = (child) =>
  new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
    if (windows) {
      spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      return;
    }
    signal(child, 'SIGTERM');
    const kill = setTimeout(() => signal(child, 'SIGKILL'), 5000);
    child.once('exit', () => clearTimeout(kill));
  });

/**
 * Runs the suites `args` ask for and ends the program, with 1 when one failed.
 *
 * - `kind` is what they are called in the last line; `note` is added to it.
 * - `times`: the file in `tests/` with the seconds each takes.
 * - `secondsUntilStopped(name)`: how long one may run before it is stopped.
 * - `start(planned)` starts what they need and gives `env(name, worker)`, the
 *   variables a suite runs with, `renew()`, called before failed suites run
 *   again, and `close()`.
 */
export const runSuites = async (
  args,
  { kind, suites, browser, concurrency, times, secondsUntilStopped, start, note = '' }
) => {
  const { part, parts, repeat, results } = args;
  const measured = JSON.parse(fs.readFileSync(path.join(web, 'tests', times), 'utf8'));
  const planned = shareOut(suites, parts, {
    repeat,
    seconds: (name) => secondsOf(name, browser, measured),
  })[part - 1];
  if (parts > 1) console.log(`Part ${part} of ${parts}: ${planned.join(', ') || 'nothing to run'}`);

  /** Every run that ended, in that order: its suite, seconds and, failed, why. */
  const runs = [];
  const writeResults = () => {
    if (!results) return;
    fs.mkdirSync(results, { recursive: true });
    fs.writeFileSync(
      path.join(results, 'results.json'),
      `${JSON.stringify({ browser, part, parts, planned, runs }, null, 2)}\n`
    );
  };
  writeResults();
  if (planned.length === 0) process.exit(0);

  /** The suites running now, to stop with everything they started. */
  const active = new Set();
  let needs;
  let stoppedBy;
  /** Those planned that have not ended, for whatever reason. */
  const unfinished = [...planned];
  const failed = [];
  /** Those of `failed` that passed when they ran again. */
  const passedAgain = [];
  const lost = () => failed.filter((name) => !passedAgain.includes(name));
  /** The last line: only what ended without a failure passed. */
  const tell = () =>
    console.log(
      `\n${planned.length - lost().length - unfinished.length} of ${
        planned.length
      } ${kind} suites passed` +
        (lost().length > 0 ? `; failed: ${lost().join(', ')}` : '') +
        (unfinished.length > 0 ? `; did not finish: ${unfinished.join(', ')}` : '') +
        (passedAgain.length > 0 ? `; passed at the second try: ${passedAgain.join(', ')}` : '') +
        note
    );
  for (const name of ['SIGINT', 'SIGTERM']) {
    process.on(name, async () => {
      if (stoppedBy) return;
      stoppedBy = name;
      console.log(`\nStopped by ${name}.`);
      await Promise.all([...active].map(stop));
      await needs?.close();
      tell();
      process.exit(name === 'SIGINT' ? 130 : 143);
    });
  }

  const workers = Math.min(concurrency, planned.length);
  // Buffered when concurrent, so that logs stay readable.
  const bufferOutput = workers > 1 || !!results;

  /** Runs one suite; resolves to { result, output }. Its pages leave pictures in `pictures`. */
  const run = async (name, worker, pictures) => {
    const env = await needs.env(name, worker);
    return new Promise((resolve) => {
      const first = [
        ...(env.HARNESS_SLOWER ? ['./tests/support/slowPage.mjs'] : []),
        ...(pictures ? ['./tests/support/lastLook.mjs'] : []),
      ].flatMap((file) => ['--import', file]);
      const suite = path.join('tests', `${name}.browser.mjs`);
      const child = spawn(process.execPath, [...first, suite], {
        cwd: web,
        stdio: bufferOutput ? ['ignore', 'pipe', 'pipe'] : 'inherit',
        detached: !windows,
        env: { ...process.env, ...env, ...(pictures ? { HARNESS_PICTURES: pictures } : {}) },
      });
      active.add(child);
      let output = '';
      const hear = (chunk) => {
        output += chunk.toString();
      };
      child.stdout?.on('data', hear);
      child.stderr?.on('data', hear);
      const seconds = secondsUntilStopped(name);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        stop(child);
      }, seconds * 1000);
      const finish = (result) => {
        clearTimeout(timer);
        active.delete(child);
        resolve({ result, output });
      };
      child.on('error', (error) => finish(`could not start: ${error.message}`));
      child.on('exit', (code, sig) => {
        if (timedOut) finish(`stopped after ${seconds} s`);
        else if (sig) finish(`killed by ${sig}`);
        // Without what it needs a live suite says so and ends with 0.
        else if (code === 0 && /^skipped/m.test(output)) finish('skipped itself');
        else finish(code);
      });
    });
  };

  let count = 0;
  /** Runs a suite, tells and notes what became of it, and whether it passed. */
  const runAndTell = async (name, worker, again) => {
    if (!bufferOutput) console.log(`\n=== ${name}`);
    count += 1;
    const kept = results && path.join(results, `${name}-${count}`);
    if (kept) fs.mkdirSync(kept, { recursive: true });
    const started = Date.now();
    const { result, output } = await run(name, worker, kept).catch((error) => ({
      result: `could not start: ${error.message}`,
      output: '',
    }));
    if (stoppedBy) return false;
    const seconds = Math.round((Date.now() - started) / 1000);
    if (bufferOutput) {
      console.log(`\n=== ${name}`);
      if (output) process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
    }
    const passed = result === 0;
    const why = typeof result === 'number' ? `with exit code ${result}` : result;
    const well = again ? 'passed at the second try' : 'passed';
    console.log(`=== ${name}: ${passed ? well : `FAILED ${why}`} (${seconds} s)`);
    runs.push({
      suite: name,
      seconds,
      ...(passed ? {} : { failed: why }),
      ...(again && { again }),
    });
    writeResults();
    if (kept && passed) fs.rmSync(kept, { recursive: true });
    else if (kept) fs.writeFileSync(path.join(kept, 'output.log'), output);
    return passed;
  };

  needs = await start(planned);
  try {
    let next = 0;
    const work = async (_, worker) => {
      while (next < planned.length && !stoppedBy) {
        const name = planned[next];
        next += 1;
        // eslint-disable-next-line no-await-in-loop
        const passed = await runAndTell(name, worker);
        if (stoppedBy) return;
        unfinished.splice(unfinished.indexOf(name), 1);
        if (!passed) failed.push(name);
      }
    };
    await Promise.all(Array.from({ length: workers }, work));

    if (args.again && repeat === 1 && failed.length > 0 && !stoppedBy) {
      await needs.renew?.();
      for (const name of failed) {
        if (stoppedBy) break;
        console.log(`\nRunning ${name} once more, by itself.`);
        // eslint-disable-next-line no-await-in-loop
        if (await runAndTell(name, 0, true)) passedAgain.push(name);
      }
    }
  } finally {
    if (!stoppedBy) await needs.close();
  }

  // Whoever stopped it tells, once what still ran has ended.
  if (stoppedBy) return;
  tell();
  // On the run's page as well, where a job that passed is not looked into.
  if (process.env.GITHUB_ACTIONS && passedAgain.length > 0) {
    console.log(`::warning::Passed at the second try only: ${passedAgain.join(', ')}`);
  }
  process.exit(lost().length > 0 ? 1 : 0);
};
