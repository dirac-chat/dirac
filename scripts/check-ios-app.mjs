#!/usr/bin/env node
// Checks which calls a finished iOS app has: Element Call's, or Dirac's own
// with the frameworks they load as the app starts.
//
//   node scripts/check-ios-app.mjs "<folder>/Dirac Dev.app" [--calls own]

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RELEASED_CALLS, iosCallsProblem } from './calls-build.mjs';

/** The program of an app: its name is in the Info.plist, which Xcode writes in binary. */
export function programOf(app, exists = existsSync) {
  const name = ['Dirac Dev', 'Dirac'].find((each) => exists(join(app, each)));
  if (!name) throw new Error(`${app} holds no program of Dirac's`);
  return join(app, name);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [app, option, calls = RELEASED_CALLS] = process.argv.slice(2);
  if (!app || (option && option !== '--calls')) throw new Error('check-ios-app.mjs <app> [--calls own]');
  const problem = iosCallsProblem(
    { program: readFileSync(programOf(app)), has: (path) => existsSync(join(app, path)) },
    calls
  );
  if (problem) {
    console.error(`${app}: ${problem}`);
    process.exit(1);
  }
  console.log(`${app} has the calls "${calls}"`);
}
