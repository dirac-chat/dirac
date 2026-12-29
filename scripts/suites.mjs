#!/usr/bin/env node
// The Suites workflow (.github/workflows/suites.yml): what its jobs run, and
// what became of it.
//
//   node scripts/suites.mjs plan <commit>            # SUITES_KIND, SUITES_BROWSERS, SUITES_SYSTEM, SUITES_NAMES, SUITES_REPEAT
//   node scripts/suites.mjs summary <results folder> # SUITES_MATRIX
//
// `plan` prints the workflow's outputs, `summary` a report in Markdown, which it
// also adds to the run's page, and then how long each suite took; it ends with 1
// when a suite failed or a job has no result.

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { namesIn, secondsOf } from '../web/tests/support/suiteParts.mjs';

/** `slow` is Chromium with its pages slowed down; only harness suites run in it. */
const BROWSERS = ['chromium', 'firefox', 'webkit', 'slow'];
const KINDS = ['harness', 'live'];
/** On a Mac each browser has one job, and one such job runs at a time. */
const SYSTEMS = ['linux', 'macos'];
/** Jobs of one browser, and jobs at once in all runs together. */
export const JOBS = 12;
/** The seconds of suites worth a job of its own, which takes a minute to set up. */
const JOB_SECONDS = 180;
/** The seconds of suites a job can run within its time limit. */
const MOST_SECONDS = 3000;

/** The jobs that run the asked suites, and the Playwright they need. */
export function plan({ kind, browsers, system = 'linux', names, repeat, runNumber }, read) {
  if (!KINDS.includes(kind)) throw new Error(`Not a kind of suites: ${kind}`);
  if (!SYSTEMS.includes(system)) throw new Error(`Not a system here: ${system}`);
  const mac = system === 'macos';
  if (mac && kind !== 'harness') throw new Error('On a Mac there are only the harness suites');
  // Commits from before it cannot slow a page down.
  const canSlow = kind === 'harness' && !mac && read('web/tests/support/slowPage.mjs') !== undefined;
  if (browsers === 'slow' && !canSlow) throw new Error('This kind of suites, this commit or this system has no slow browser');
  const asked = browsers === 'all' ? BROWSERS.filter((browser) => browser !== 'slow' || canSlow) : [browsers];
  if (!asked.every((browser) => BROWSERS.includes(browser))) {
    throw new Error(`Not a browser here: ${browsers}`);
  }
  const suites = namesIn([names ?? '']);
  for (const suite of suites) {
    if (!/^[a-z0-9-]{1,60}$/.test(suite) || read(`web/tests/${suite}.browser.mjs`) === undefined) {
      throw new Error(`No such suite in this commit: ${suite}`);
    }
  }
  if (!/^[1-9]\d{0,2}$/.test(repeat)) throw new Error(`Not a number of times: ${repeat}`);
  const times = read(`web/tests/${kind}-times.json`);
  if (times === undefined) {
    throw new Error('This commit cannot share its suites out yet: merge master into it first');
  }
  const lock = JSON.parse(read('web/package-lock.json'));
  const playwright = lock.packages['node_modules/playwright-core'].version;
  if (!/^\d+\.\d+\.\d+$/.test(playwright)) throw new Error(`Not a Playwright release: ${playwright}`);

  const measured = JSON.parse(times);
  const jobs = asked.flatMap((browser) => {
    const all = suites.length > 0 ? suites : Object.keys(measured.chromium);
    const seconds = Number(repeat) * all.reduce((sum, suite) => sum + secondsOf(suite, browser, measured), 0);
    if (seconds > (mac ? 1 : JOBS) * MOST_SECONDS) {
      throw new Error(`${repeat} times is too much for one run in ${browser}: ask for fewer suites or times`);
    }
    const parts = mac ? 1 : Math.min(JOBS, Math.ceil(seconds / JOB_SECONDS), Number(repeat) * all.length);
    return Array.from({ length: parts }, (_, index) => ({ browser, part: index + 1, parts }));
  });
  // Each job waits for a machine of its number; small runs begin at different ones.
  const matrix = jobs.map((job, index) => ({ ...job, machine: ((Number(runNumber) * 5 + index) % JOBS) + 1 }));
  return { matrix: JSON.stringify({ include: matrix }), playwright, suites: suites.join(' ') };
}

const PLAIN = (text) => String(text).replace(/[^\w .:/-]/g, '');

/** The report of a run: `results` are the `results.json` of its jobs. */
export function summary(jobs, results) {
  const failed = [];
  const second = [];
  const missing = [];
  const lengths = {};
  let count = 0;
  for (const { browser, part, parts } of jobs) {
    const where = `${browser}, part ${part} of ${parts}`;
    const result = results.find((each) => each.browser === browser && each.part === part);
    if (!result) {
      missing.push(`${where}: no result, see its log`);
      continue;
    }
    count += result.planned.length;
    for (const suite of new Set(result.planned)) {
      const name = PLAIN(suite);
      const runs = result.runs.filter((run) => run.suite === suite);
      const first = runs.filter((run) => !run.again);
      const bad = first.filter((run) => run.failed !== undefined);
      const wanted = result.planned.filter((each) => each === suite).length;
      if (first.length < wanted) missing.push(`${name} (${where}): ${first.length} of ${wanted} runs ended`);
      if (bad.length > 0) {
        const again = runs.some((run) => run.again && run.failed === undefined);
        const why = [...new Set(bad.map((run) => PLAIN(run.failed)))].join(', ');
        (again ? second : failed).push({ name, browser, where, why, bad: bad.length, runs: first.length });
      }
      const passed = runs.filter((run) => run.failed === undefined).map((run) => run.seconds);
      ((lengths[browser] ??= {})[name] ??= []).push(...passed);
    }
  }
  const lines = (title, entries) => (entries.length > 0 ? [`### ${title}`, '', ...entries.map((each) => `- ${each}`), ''] : []);
  const told = ({ name, where, why, bad, runs }) => `**${name}** (${where}): ${why}${runs > 1 ? `, ${bad} of ${runs} runs` : ''}`;
  const bad = failed.length + missing.length;
  const text = [
    `## ${bad > 0 ? 'Not all suites passed' : 'All suites passed'}`,
    '',
    `${count} runs planned in ${jobs.length} jobs.`,
    '',
    ...lines('Failed', failed.map(told)),
    ...lines('Passed at the second try', second.map(told)),
    ...lines('Not run to the end', missing),
  ].join('\n');
  const median = (all) => [...all].sort((one, other) => one - other)[Math.floor((all.length - 1) / 2)];
  const times = Object.fromEntries(
    Object.entries(lengths).map(([browser, suites]) => [
      browser,
      Object.fromEntries(
        Object.entries(suites)
          .filter(([, all]) => all.length > 0)
          .sort(([one], [other]) => (one < other ? -1 : 1))
          .map(([suite, all]) => [suite, median(all)])
      ),
    ])
  );
  return { text, times, passed: bad === 0 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, target] = process.argv.slice(2);
  if (command === 'plan') {
    const read = (path) => {
      try {
        return execFileSync('git', ['show', `${target}:${path}`], {
          encoding: 'utf8',
          maxBuffer: 1 << 28,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
      } catch {
        return undefined;
      }
    };
    const { SUITES_KIND, SUITES_BROWSERS, SUITES_SYSTEM, SUITES_NAMES, SUITES_REPEAT, GITHUB_RUN_NUMBER } = process.env;
    try {
      const outputs = plan(
        {
          kind: SUITES_KIND,
          browsers: SUITES_BROWSERS,
          system: SUITES_SYSTEM,
          names: SUITES_NAMES,
          repeat: SUITES_REPEAT,
          runNumber: GITHUB_RUN_NUMBER ?? 0,
        },
        read
      );
      for (const [name, value] of Object.entries(outputs)) console.log(`${name}=${value}`);
    } catch (error) {
      console.error(`::error::${error.message.replace(/\s+/g, ' ')}`);
      process.exit(1);
    }
  } else if (command === 'summary') {
    // A folder for each job; with one job alone its files can lie at the top.
    const results = (existsSync(target) ? ['.', ...readdirSync(target)] : [])
      .map((name) => join(target, name, 'results.json'))
      .filter((file) => existsSync(file))
      .map((file) => JSON.parse(readFileSync(file, 'utf8')));
    const { text, times, passed } = summary(JSON.parse(process.env.SUITES_MATRIX).include, results);
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
    // For web/tests/harness-times.json or live-times.json; not part of the report.
    console.log(`::group::Seconds of each suite\n${JSON.stringify(times, null, 2)}\n::endgroup::`);
    if (!passed) process.exitCode = 1;
  } else {
    console.error('Usage: suites.mjs plan <commit> | summary <results folder>');
    process.exit(2);
  }
}
