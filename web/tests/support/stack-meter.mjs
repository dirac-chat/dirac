// How much of its WebAssembly stack the backend uses while a live suite
// runs. Loaded before the suite, with the backend built to measure it:
//
//   node scripts/build-backend-web.mjs --stack-meter     (repository root)
//   node --import ./tests/support/stack-meter.mjs tests/crypto.browser.mjs
//
// The backend's workers in that build say how deep their stack went, and
// fail past half of it (`stack_meter` in backend/host-web/src/lib.rs). They
// say it on the broadcast channel `dirac-stack`, which every page here
// passes on to its console: the app runs them as shared workers, whose
// console a test reads only by attaching the browser's debugger to them,
// and that changes how the app runs. This prints each line and, at exit,
// the deepest use: `stack-meter: at most <bytes> of <bytes>`. The suite's
// exit code is 1 when a worker went over its budget.

import { chromium, firefox, webkit } from 'playwright-core';

let deepest = 0;
let size = 0;
let over = false;
const workers = new Set();
const lines = new Set();

const heard = (text) => {
  if (!text.startsWith('dirac-stack: ')) return;
  // Every page hears every line: once is enough.
  if (lines.has(text)) return;
  lines.add(text);
  console.log(`stack-meter: ${text}`);
  const used = /^dirac-stack: (.*): (\d+) of (\d+) bytes$/.exec(text);
  if (used) {
    workers.add(used[1]);
    deepest = Math.max(deepest, Number(used[2]));
    size = Number(used[3]);
  }
  if (/^dirac-stack: .*: over budget/.test(text)) over = true;
};

const watchPage = (page) => {
  page.on('console', (message) => heard(message.text()));
  page.on('pageerror', (error) => {
    if (/stack|unreachable|budget/i.test(String(error)))
      console.log(`stack-meter: page error: ${error}`);
  });
};

const watchContext = async (context) => {
  await context.addInitScript(() => {
    new BroadcastChannel('dirac-stack').onmessage = ({ data }) => console.log(String(data));
  });
  context.on('page', watchPage);
  context.pages().forEach(watchPage);
  return context;
};

for (const type of [chromium, firefox, webkit]) {
  const launch = type.launch.bind(type);
  type.launch = async (...args) => {
    const browser = await launch(...args);
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...options) => watchContext(await newContext(...options));
    return browser;
  };
  const persistent = type.launchPersistentContext.bind(type);
  type.launchPersistentContext = async (...args) => watchContext(await persistent(...args));
}

process.on('exit', () => {
  console.log(
    workers.size === 0
      ? 'stack-meter: no backend worker was heard'
      : `stack-meter: at most ${deepest} of ${size} bytes, in ${workers.size} workers`
  );
  if (over) {
    console.log('stack-meter: a worker went over its budget');
    process.exitCode = 1;
  }
});
