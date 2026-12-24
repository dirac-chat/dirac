// How `tests/harness-suites.mjs` and `.github/workflows/suites.yml` share the
// harness suites out between machines: by how long each takes
// (`tests/harness-times.json`), so that all of them end at about the same time.

import fs from 'node:fs';

/** What a suite without a measured time counts as. */
const UNKNOWN_SECONDS = 30;

const TIMES = JSON.parse(
  fs.readFileSync(new URL('../harness-times.json', import.meta.url), 'utf8')
);

/** The seconds a suite takes in a browser, as far as they were measured. */
export const secondsOf = (suite, browser, times = TIMES) =>
  times[browser]?.[suite] ?? times.chromium?.[suite] ?? UNKNOWN_SECONDS;

/** The names in arguments that separate them by spaces, commas or both. */
export const namesIn = (words) => words.flatMap((word) => word.split(/[\s,]+/)).filter(Boolean);

/** `3/12` as numbers: the third of twelve parts. */
export const readPart = (text) => {
  const [, part, parts] = /^(\d{1,3})\/(\d{1,3})$/.exec(text ?? '')?.map(Number) ?? [];
  if (!(part >= 1 && part <= parts)) throw new Error(`Not a part, as 3/12 is one: ${text}`);
  return { part, parts };
};

/**
 * The runs of every part, `repeat` runs of each suite in all: the longest
 * suite first, each to the part with the least to do. A part runs them round
 * after round, the longest first, so that its workers end together; one part
 * alone keeps the order the suites are given in.
 */
export const shareOut = (suites, parts, { repeat = 1, seconds = secondsOf } = {}) => {
  const runs = Array.from({ length: repeat }, (_, round) =>
    suites.map((suite) => ({ suite, round, length: seconds(suite) }))
  ).flat();
  const shares = Array.from({ length: parts }, () => ({ length: 0, runs: [] }));
  if (parts === 1) return [runs.map(({ suite }) => suite)];
  runs
    .sort((one, other) => other.length - one.length || one.round - other.round)
    .forEach((run) => {
      const share = shares.reduce((least, each) => (each.length < least.length ? each : least));
      share.length += run.length;
      share.runs.push(run);
    });
  return shares.map((share) =>
    share.runs.sort((one, other) => one.round - other.round).map(({ suite }) => suite)
  );
};
