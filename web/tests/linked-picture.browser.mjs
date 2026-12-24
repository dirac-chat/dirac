// A picture on another site that cannot be saved. In a browser tab of the
// desktop app the app asks the site; when it does not get the picture, the
// notice says why and offers to open it, and the page itself asks the site
// nothing: only the press does, as a plain link that names neither the tab
// nor where it came from. On a page of a Dirac server the notice says why,
// and in the web client the page asks the site itself, as before.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.LINKED_PICTURE_TEST_BROWSER ?? 'msedge');
const base = process.env.LINKED_PICTURE_TEST_URL ?? 'http://127.0.0.1:8099';
const PATIENCE = { timeout: 15_000 };
const REASON = 'This link does not lead to a picture, so Dirac did not save it.';

/** What the other site was asked. It lets no page of another site read an answer. */
let asked = [];
const site = http.createServer((request, response) => {
  if (request.url.startsWith('/heron.png')) asked.push(request);
  response.setHeader('Content-Type', 'text/html');
  response.end('<!doctype html><title>the picture</title>');
});
site.listen(0, '127.0.0.1');
await once(site, 'listening');
const { port } = /** @type {import('node:net').AddressInfo} */ (site.address());
const picture = `http://127.0.0.1:${port}/heron.png?size=large`;

/** Presses Download in the view `host` and answers its page once the notice says it failed. */
const failedIn = async (host, reason) => {
  asked = [];
  const context = await browser.newContext({ viewport: { width: 700, height: 400 } });
  const served = [];
  await context.route('**/_dirac/linked?**', async (route) => {
    served.push(new URL(route.request().url()).searchParams.get('url'));
    await route.fulfill({ status: 400, contentType: 'text/plain', body: REASON });
  });
  const page = await context.newPage();
  const query = new URLSearchParams({ picture, ...(host && { host }) });
  await page.goto(`${base}/tests/linked-picture.html?${query}`);
  await page.getByRole('button', { name: 'Download', exact: true }).click(PATIENCE);
  await page.getByText(`Failed to download heron.png: ${reason}`).waitFor(PATIENCE);
  return { context, page, served, open: page.getByRole('link', { name: 'Open Picture' }) };
};

try {
  {
    const { context, page, served, open } = await failedIn('desktop', REASON);
    assert.deepEqual(served, [picture], 'the app was asked');
    await page.waitForTimeout(300);
    assert.equal(asked.length, 0, 'the page asks the site nothing');
    const words = page.getByText(REASON);
    assert.ok(
      await words.evaluate((text) => text.scrollWidth <= text.clientWidth),
      'the whole reason shows'
    );
    const [tab] = await Promise.all([context.waitForEvent('page', PATIENCE), open.click()]);
    await tab.waitForURL(picture, PATIENCE);
    assert.equal(await tab.evaluate(() => window.opener), null);
    assert.equal(asked.length, 1);
    const [{ method, headers }] = asked;
    assert.equal(method, 'GET');
    assert.equal(headers.origin, undefined);
    assert.equal(headers.referer, undefined);
    await context.close();
  }
  {
    const { context, served, open } = await failedIn('server', REASON);
    assert.deepEqual(served, [picture]);
    assert.equal(await open.count(), 0);
    assert.equal(asked.length, 0);
    await context.close();
  }
  {
    const { context, served, open } = await failedIn(
      undefined,
      'its website does not let other sites download it.'
    );
    assert.deepEqual(served, []);
    assert.equal(await open.count(), 0);
    assert.equal(asked.length, 1, 'the page asked the site');
    await context.close();
  }
  console.log('linked-picture: ok');
} finally {
  await browser.close();
  site.close();
}
