// The search index benchmark in a browser; run Vite first. See
// `backend/index/examples/bench.rs` for what it measures.
import { chromium } from 'playwright-core';

const channel = process.env.SEARCH_BENCH_BROWSER;
const browser = await chromium.launch({ ...(channel ? { channel } : {}), headless: true });
try {
  console.log(JSON.stringify({ browser: browser.version() }));
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.exposeFunction('report', (value) => console.log(JSON.stringify(value)));
  await page.goto(
    `${process.env.SEARCH_BENCH_URL ?? 'http://127.0.0.1:8083'}/perf/search-index.html`
  );
  await page.evaluate(
    (size) =>
      new Promise((resolve, reject) => {
        const worker = new Worker('/perf/search-index.worker.ts', { type: 'module' });
        worker.onerror = (event) => reject(new Error(event.message));
        worker.onmessage = async ({ data }) => {
          await window.report(data);
          if (data.error) reject(new Error(data.error));
          if (data.done) resolve();
        };
        worker.postMessage({ size });
      }),
    Number(process.env.SEARCH_BENCH_SIZE ?? 300000)
  );
} finally {
  await browser.close();
}
