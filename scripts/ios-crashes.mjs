// What macOS wrote down of the app's crashes in a simulator: node scripts/ios-crashes.mjs <app> <since>
//
// Prints each and fails if there is one: to a test a crash looks like a call that does not come up.
// Only of what kind it was and where in the code, as the log of a run is public.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** One of macOS's reports (`.ips`: a line about it, then itself) in a few lines. */
export const crashIn = (text) => {
  const report = JSON.parse(text.slice(text.indexOf('\n') + 1));
  const { exception = {}, termination = {}, asi = {}, threads = [], usedImages = [] } = report;
  const at = threads[report.faultingThread] ?? {};
  return [
    `${report.procName}: ${[exception.type, exception.signal, termination.indicator].filter(Boolean).join(', ')}`,
    ...Object.values(asi).flat().map((said) => `  said: ${String(said).trim().slice(0, 300)}`),
    `  on ${at.queue ?? at.name ?? `thread ${report.faultingThread}`}:`,
    ...(at.frames ?? [])
      .slice(0, 16)
      .map((frame) => `    ${usedImages[frame.imageIndex]?.name ?? '?'} ${frame.symbol ?? `+${frame.imageOffset}`}`),
  ].join('\n');
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [app, since] = process.argv.slice(2);
  const place = path.join(homedir(), 'Library/Logs/DiagnosticReports');
  let names = [];
  try {
    names = readdirSync(place);
  } catch {
    // Made with the first report.
  }
  const crashes = names
    .filter((name) => name.startsWith(app) && name.endsWith('.ips'))
    .map((name) => path.join(place, name))
    .filter((file) => statSync(file).mtimeMs / 1000 >= Number(since))
    .map((file) => crashIn(readFileSync(file, 'utf8')));
  console.log(crashes.length > 0 ? crashes.join('\n') : 'the app did not crash');
  process.exitCode = crashes.length > 0 ? 1 : 0;
}
