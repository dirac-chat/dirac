import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(
    `${process.env.FTS_BENCH_URL ?? 'http://127.0.0.1:8083'}/perf/fts-benchmark.html`
  );
  const result = await page.evaluate(async () => {
    const { MessageIndexClient } = await import(
      '/src/app/features/message-index/MessageIndexClient.ts'
    );
    const client = new MessageIndexClient();
    await client.init('@synthetic-search-test:invalid');
    if (!client.isPersistentStorageAvailable()) throw new Error('OPFS unavailable');
    const events = Array.from({ length: 1500 }, (_, i) => ({
      eventId: `$${String(i).padStart(6, '0')}`,
      roomId: '!test',
      sender: '@other:test',
      originServerTs: Math.floor(i / 5),
      type: 'm.room.message',
      contentKind: /** @type {const} */ ('message'),
      msgtype: 'm.text',
      body: i % 100 === 0 ? 'rare common' : 'common',
      searchText: i % 100 === 0 ? 'rare common' : 'common',
      effectiveContent: { body: i % 100 === 0 ? 'rare common' : 'common' },
      mentionsRoom: false,
      mentionsUser: false,
      mentions: [],
      hasUrl: false,
      hasMedia: false,
      hasAttachment: false,
      hasPoll: false,
      hasSticker: false,
      urls: [],
    }));
    try {
      for (let i = 0; i < events.length; i += 100)
        await client.indexEvents(events.slice(i, i + 100));
      const first = await client.search(['!test'], 'common', 'recent', 20);
      let countFinished = false;
      const countPromise = client.searchCount(['!test'], 'common').then((count) => {
        countFinished = true;
        return count;
      });
      const last = first.results.at(-1);
      const second = await client.search(
        ['!test'],
        'common',
        'recent',
        20,
        JSON.stringify({ ts: last.origin_server_ts, eventId: last.event_id })
      );
      const pageBeforeCount = !countFinished;
      const count = await countPromise;
      const abort = new AbortController();
      const cancel = client
        .searchCount(
          ['!test'],
          'common',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          abort.signal
        )
        .then(
          () => false,
          (error) => error.name === 'AbortError'
        );
      abort.abort();
      const cancelled = await cancel;
      const rare = await client.search(['!test'], 'rare', 'rank', 20);
      const mentions = await client.scanMentions('!test', 100);
      await client.updateEventContent('$001499', { body: 'edited', msgtype: 'm.text' });
      const reset = await client.scanMentions(
        '!test',
        100,
        mentions.cursor,
        undefined,
        mentions.version
      );
      const afterEdit = await client.searchCount(['!test'], 'common');
      return {
        first: first.results.map((row) => row.event_id),
        second: second.results.map((row) => row.event_id),
        hasMore: first.hasMore,
        pageBeforeCount,
        count,
        cancelled,
        rareCount: rare.results.length,
        rareHasMore: rare.hasMore,
        scanCount: mentions.rows.length,
        reset: reset.reset,
        afterEdit,
      };
    } finally {
      await client.close();
    }
  });
  assert.equal(result.first.length, 20);
  assert.equal(result.second.length, 20);
  assert.equal(new Set([...result.first, ...result.second]).size, 40);
  assert.equal(result.hasMore, true);
  assert.equal(result.pageBeforeCount, true);
  assert.equal(result.count, 1500);
  assert.equal(result.cancelled, true);
  assert.equal(result.rareCount, 15);
  assert.equal(result.rareHasMore, false);
  assert.equal(result.scanCount, 100);
  assert.equal(result.reset, true);
  assert.equal(result.afterEdit, 1499);
  console.log(JSON.stringify(result));
  await context.close();
} finally {
  await browser.close();
}
