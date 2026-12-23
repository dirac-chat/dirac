// Shows whether the web client looks the same before and after a change:
//
//   node tests/screen-compare.mjs [screen...] [options]
//
// `tests/README.md` has the options and what is compared ("Comparing how the
// app looks"). Ends with 0 when nothing differs, 1 when something does, and 2
// when the comparison itself failed.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { WEB, WORK, buildVersion } from './support/screenBuilds.mjs';
import { reportOf } from './support/screenReport.mjs';
import {
  WIDTHS,
  compareBuilds,
  findBrowser,
  groupDifferences,
  placesInWords,
  planScreens,
} from './support/screenRun.mjs';
import { SCREENS } from './support/screens.mjs';

/** How many differences the terminal lists; the report has them all. */
const LISTED = 20;

/** Where this branch left `master`: its commits and what is not committed yet are the change. */
const branchPoint = () => {
  try {
    const git = (...args) =>
      execFileSync('git', args, { cwd: WEB, stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim();
    return git('merge-base', 'HEAD', 'origin/master');
  } catch {
    return 'HEAD';
  }
};

const main = async () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      before: { type: 'string' },
      after: { type: 'string' },
      widths: { type: 'string' },
      report: { type: 'string' },
      list: { type: 'boolean' },
    },
  });
  if (values.list) {
    console.log(SCREENS.map(({ name }) => name).join('\n'));
    return 0;
  }
  const widths = values.widths?.split(',').map(Number) ?? WIDTHS;
  if (widths.some((width) => !WIDTHS.includes(width))) {
    throw new Error(`The widths are ${WIDTHS.join(', ')}`);
  }
  const plan = planScreens(positionals, widths);
  if (plan.length === 0) throw new Error('No screen is taken at these widths');
  const began = Date.now();
  const browser = await findBrowser(process.env.SCREENS_BROWSER);

  console.log('Building both versions');
  const [before, after] = await Promise.all([
    buildVersion(values.before ?? branchPoint(), 'before', console.log),
    buildVersion(values.after ?? WEB, 'after', console.log),
  ]);
  console.log(`  before: ${before.name}\n  after:  ${after.name}`);

  let told = 0;
  const { found, problems, failures, shots } = await compareBuilds(
    { before: before.folder, after: after.folder },
    plan,
    {
      browser,
      workers: Number(process.env.SCREENS_WORKERS) || undefined,
      onScreen: (_job, done, all) => {
        const tenths = Math.floor((done / all) * 10);
        if (tenths > told) console.log(`  ${tenths * 10}% of ${all} screens`);
        told = Math.max(told, tenths);
      },
    }
  );
  const groups = groupDifferences(found);
  const seconds = Math.round((Date.now() - began) / 1000);
  const summary = `${shots} pictures of ${plan.length} screens and widths in ${seconds} s`;
  const file = path.resolve(values.report ?? path.join(WORK, 'report.html'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    reportOf({ before: before.name, after: after.name, groups, problems, failures, summary })
  );

  groups.slice(0, LISTED).forEach(({ words, places }) => {
    const [first, ...more] = placesInWords(places);
    console.log(`- ${words}\n    ${first}${more.length > 0 ? ` and ${more.length} more` : ''}`);
  });
  if (groups.length > LISTED) console.log(`- and ${groups.length - LISTED} more in the report`);
  failures.forEach((text) => console.log(`Not compared, reached in neither build: ${text}`));
  problems.forEach((text) => console.log(`Note: ${text}`));
  console.log(`${groups.length === 0 ? 'No' : groups.length} differences; ${summary}\n${file}`);
  return groups.length === 0 && failures.length === 0 ? 0 : 1;
};

process.exitCode = await main().catch((error) => {
  console.error(error.message);
  return 2;
});
