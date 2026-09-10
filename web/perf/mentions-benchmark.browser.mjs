// Run Vite first. Each backend gets a fresh, disposable browser context.
import { chromium } from 'playwright-core';

const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  console.log(JSON.stringify({ browser: browser.version() }));
  for (const opfs of [false, true]) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.exposeFunction('report', (value) =>
        console.log(JSON.stringify({ opfs, ...value }))
      );
      await page.goto(
        `${process.env.FTS_BENCH_URL ?? 'http://127.0.0.1:8083'}/perf/fts-benchmark.html`
      );
      await page.evaluate(
        ({ opfs, size, migration }) =>
          new Promise((resolve, reject) => {
            const worker = new Worker(
              migration
                ? '/perf/mentions-migration.worker.ts'
                : '/perf/mentions-benchmark.worker.ts',
              { type: 'module' }
            );
            worker.onerror = (event) => reject(new Error(event.message));
            worker.onmessage = async ({ data }) => {
              await window.report(data);
              if (data.error) {
                worker.terminate();
                reject(new Error(data.error));
              }
              if (data.done) {
                worker.terminate();
                resolve();
              }
            };
            worker.postMessage({ opfs, size });
          }),
        {
          opfs,
          size: Number(process.env.FTS_BENCH_SIZE ?? 300000),
          migration: process.env.MENTIONS_BENCH_MIGRATION === 'true',
        }
      );
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
