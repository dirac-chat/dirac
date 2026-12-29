// The part of a long list that is mounted, and how it grows and shrinks as the
// view moves: what is asked for at each end and when, which rows leave, and
// what stays in place meanwhile. Run it with a local Vite server:
// TIMELINE_PAGING_TEST_URL=http://127.0.0.1:8099 node tests/timeline-paging.browser.mjs
import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.TIMELINE_PAGING_TEST_BROWSER ?? 'msedge');
const base = process.env.TIMELINE_PAGING_TEST_URL ?? 'http://127.0.0.1:8099';
const only = process.env.TIMELINE_PAGING_ONLY;
const failed = [];
let passed = 0;

const page = await (await browser.newContext({ viewport: { width: 500, height: 600 } })).newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
await page.goto(`${base}/tests/timeline-paging.html`);
await page.waitForFunction(() => window.paging);

const test = async (name, run) => {
  if (only && !name.includes(only)) return;
  try {
    await run();
    assert.deepEqual(errors, []);
    passed += 1;
  } catch (error) {
    failed.push(name);
    console.error(`FAILED ${name}\n${error.message}\n`);
  }
  errors.length = 0;
};

const VIEW = 400;
const LIMIT = 20;
const open = (given, range, top = 0, strict = false) =>
  page.evaluate((all) => window.paging.open(all.given, all.range, all.top, all.strict), {
    given,
    range,
    top,
    strict,
  });
const rest = () => page.evaluate(() => window.paging.rest());
const part = () => page.evaluate(() => window.paging.part());
const stands = () => page.evaluate(() => window.paging.stands());
const asks = () => page.evaluate(() => window.paging.asks);
const forget = () =>
  page.evaluate(() => {
    window.paging.asks.length = 0;
  });
const change = (what, range) =>
  page.evaluate(([one, two]) => window.paging.change(one, two), [what, range]);
const putRow = (row, top) =>
  page.evaluate(([one, two]) => window.paging.putRow(one, two), [row, top]);
const toEdge = (edge) =>
  page.evaluate((which) => {
    const { scroller } = window.paging;
    scroller().scrollTop = which === 'top' ? -1_000_000 : 1_000_000;
  }, edge);
const what = (list) => list.map((ask) => ask.what);
const near = (is, was, text) => assert.ok(Math.abs(is - was) <= 1, `${text}: ${was}, then ${is}`);

/** The mounted rows cover the view, but for what stands at the ends of the list. */
const covers = async (text) => {
  const boxes = Object.values(await stands());
  const { start, end } = await part();
  const top = Math.min(...boxes.map(([one]) => one));
  const bottom = Math.max(...boxes.map(([, one]) => one));
  assert.ok(top <= 0 || start === 0, `${text}: nothing above ${top}`);
  assert.ok(bottom >= VIEW || end === 200, `${text}: nothing below ${bottom}`);
};

/** Both ways to keep the place, and both ways to lay out. */
const WAYS = [
  ['kept by the helper', { keeps: 'helper' }],
  ['kept by the page', { keeps: 'page' }],
  ['from the bottom', { keeps: 'page', fromBottom: true }],
];

const cases = async (way, given, strict) => {
  /** Opens with a row at a place in the view, and nothing asked for so far. */
  const reading = async (range, row, at = 100, more = {}) => {
    await open({ ...given, ...more, deaf: true }, range, 0, strict);
    await putRow(row, at);
    await rest();
    await change({ deaf: false });
    await forget();
  };

  await test(`away from the ends nothing is asked for (${way})`, async () => {
    await reading({ start: 60, end: 120 }, 90);
    for (const row of [85, 95, 80, 90]) {
      await putRow(row, 100);
      await rest();
    }
    assert.deepEqual(await asks(), []);
    assert.deepEqual(await part(), { start: 60, end: 120 });
  });

  await test(`older rows join a page at a time, and nothing moves (${way})`, async () => {
    await reading({ start: 60, end: 120 }, 90);
    await putRow(60, 30);
    const { 60: before, 65: other } = await stands();
    await rest();
    const asked = await asks();
    assert.deepEqual(what(asked), ['rows']);
    assert.equal(asked[0].range.start, 60 - LIMIT);
    assert.equal((await part()).start, 60 - LIMIT);
    const after = await stands();
    near(after[60][0], before[0], 'the first row');
    near(after[65][0], other[0], 'a row in the middle');
  });

  await test(`newer rows join a page at a time, and nothing moves (${way})`, async () => {
    await reading({ start: 60, end: 120 }, 90);
    await putRow(119, VIEW - 100);
    const { 119: before } = await stands();
    await rest();
    const asked = await asks();
    assert.deepEqual(what(asked), ['rows']);
    assert.equal(asked[0].range.end, 120 + LIMIT);
    near((await stands())[119][0], before[0], 'the last row');
  });

  await test(`rows far past the other end leave, those near it stay (${way})`, async () => {
    await reading({ start: 40, end: 120 }, 80);
    await putRow(40, 30);
    await rest();
    const [up] = await asks();
    const far = VIEW + 2 * VIEW;
    assert.ok(up.range.end < 120, 'nothing left below');
    for (let row = up.range.end; row < 120; row += 1)
      assert.ok(up.stood[row][0] >= far - 2, `${row} left from ${up.stood[row][0]}`);
    assert.ok(up.stood[up.range.end - 1][0] < far + 2, 'one stays that is too far');

    await reading({ start: 40, end: 120 }, 80);
    await putRow(119, VIEW - 100);
    await rest();
    const [down] = await asks();
    assert.ok(down.range.start > 40, 'nothing left above');
    for (let row = 40; row < down.range.start; row += 1)
      assert.ok(down.stood[row][1] <= -2 * VIEW + 2, `${row} left from ${down.stood[row][1]}`);
    // One more may stay.
    assert.ok(down.stood[down.range.start + 1][1] > -2 * VIEW - 2, 'two stay that are too far');
  });

  await test(`rows that are not to be found do not hold those beyond them (${way})`, async () => {
    await reading({ start: 40, end: 120 }, 80, 100, { missing: [119, 118, 117] });
    await putRow(40, 30);
    await rest();
    assert.ok((await asks())[0].range.end < 117);
  });

  await test(`with every row far from the view only the nearest stays (${way})`, async () => {
    // What stands for the rows to come is four views high, the view at its far side.
    const beyond = async (edge) => {
      await open({ ...given, ahead: 4 * VIEW, deaf: true }, { start: 40, end: 120 }, 0, strict);
      await toEdge(edge);
      await rest();
      await change({ deaf: false });
      await forget();
      await page.evaluate(() => window.paging.check());
      await rest();
      return (await asks()).filter((ask) => ask.what === 'rows').map((ask) => ask.range);
    };
    const [down, ...further] = await beyond('bottom');
    assert.equal(down.end, 120 + LIMIT);
    assert.ok(down.start >= 118 && down.start < 120, `${down.start} is the first to stay`);
    const [up, ...older] = await beyond('top');
    assert.equal(up.start, 40 - LIMIT);
    assert.ok(up.end > 40 && up.end <= 42, `${up.end - 1} is the last to stay`);
    for (const { start, end } of [...further, ...older])
      assert.ok(end - start < 90, `${end - start} rows at once`);
  });

  await test(`rows that draw nothing are not looked up one by one (${way})`, async () => {
    // The helper has to find a row to keep the place by.
    if (given.keeps === 'helper') return;
    const looked = async (count, range, ends) => {
      const list = { ...given, ...ends, count, undrawn: true, deaf: true };
      await open(list, range, 0, strict);
      await rest();
      await forget();
      return page.evaluate(() => {
        const { lookups, check, asks: asked } = window.paging;
        lookups.count = 0;
        check();
        return { lookups: lookups.count, asked: asked.map((ask) => ask.range) };
      });
    };
    for (const mounted of [200, 2000]) {
      const all = mounted + 1000;
      const up = await looked(all, { start: 1000, end: all }, { newer: false });
      assert.deepEqual(up.asked, [{ start: 1000 - LIMIT, end: all }]);
      const down = await looked(all, { start: 0, end: mounted }, { older: false });
      assert.deepEqual(down.asked, [{ start: 0, end: mounted + LIMIT }]);
      assert.ok(up.lookups + down.lookups < 5, `${up.lookups} and ${down.lookups} of ${mounted}`);
    }
  });

  await test(`with little beyond the other end nothing leaves (${way})`, async () => {
    await reading({ start: 40, end: 60 }, 50);
    await putRow(40, 30);
    await rest();
    assert.equal((await asks())[0].range.end, 60);
  });

  await test(`the first page is cut at the start of the list (${way})`, async () => {
    await reading({ start: 7, end: 60 }, 30);
    await putRow(7, 30);
    await rest();
    assert.deepEqual(what(await asks()), ['rows']);
    assert.equal((await part()).start, 0);
  });

  await test(`at the oldest row older ones are asked for, once (${way})`, async () => {
    await reading({ start: 0, end: 60 }, 30);
    await toEdge('top');
    await rest();
    await rest();
    // They were refused, or are long in coming: that asks for nothing more.
    assert.deepEqual(what(await asks()), ['older']);
    assert.deepEqual(await part(), { start: 0, end: 60 });
    // Drawn anew nothing is asked again either.
    await change({});
    await rest();
    assert.deepEqual(what(await asks()), ['older']);
    // Gone away and back, the end is asked for again.
    await putRow(30, 100);
    await rest();
    assert.deepEqual(what(await asks()), ['older']);
    await toEdge('top');
    await rest();
    assert.deepEqual(what(await asks()), ['older', 'older']);
    // And whenever the page has it look.
    await page.evaluate(() => window.paging.check());
    assert.deepEqual(what(await asks()), ['older', 'older', 'older']);
  });

  await test(`at the newest row newer ones are asked for, once (${way})`, async () => {
    await reading({ start: 140, end: 200 }, 170);
    await toEdge('bottom');
    await rest();
    await change({});
    await rest();
    assert.deepEqual(what(await asks()), ['newer']);
    assert.deepEqual(await part(), { start: 140, end: 200 });
  });

  await test(`with an end reached nothing is asked for there (${way})`, async () => {
    await reading({ start: 0, end: 200 }, 100, 100, { older: false, newer: false });
    await toEdge('top');
    await rest();
    await toEdge('bottom');
    await rest();
    assert.deepEqual(await asks(), []);
    // What stood there comes back: it is looked at again.
    await change({ newer: true });
    await toEdge('bottom');
    await rest();
    assert.deepEqual(what(await asks()), ['newer']);
  });

  await test(`rows that were loaded join as the end is still in view (${way})`, async () => {
    await reading({ start: 0, end: 60 }, 30);
    await toEdge('top');
    await rest();
    assert.deepEqual(what(await asks()), ['older']);
    // The same rows are mounted, 50 older ones stand before them now.
    await change({ first: -50, count: 250 }, { start: 50, end: 110 });
    await rest();
    const asked = await asks();
    assert.equal(asked[1].what, 'rows');
    assert.equal(asked[1].range.start, 50 - LIMIT);
    await covers('after they joined');
  });

  await test(`rows loaded past the mounted ones join as that end is in view (${way})`, async () => {
    await reading({ start: 140, end: 200 }, 170);
    await toEdge('bottom');
    await rest();
    assert.deepEqual(what(await asks()), ['newer']);
    // The same rows are mounted, by the same numbers.
    await change({ count: 250 }, { start: 140, end: 200 });
    await rest();
    const asked = await asks();
    assert.equal(asked[1]?.what, 'rows');
    assert.equal(asked[1].range.end, 200 + LIMIT);
  });

  await test(`a quick way up comes to the start, always with rows in view (${way})`, async () => {
    await reading({ start: 140, end: 200 }, 170);
    let most = 0;
    for (let turn = 0; turn < 60 && (await part()).start > 0; turn += 1) {
      await toEdge('top');
      await rest();
      await covers('on the way');
      const { start, end } = await part();
      most = Math.max(most, end - start);
    }
    assert.equal((await part()).start, 0);
    // A page before, some views of rows, and never all of them.
    assert.ok(most < 90, `${most} rows at once`);
    const rows = (await asks()).filter((ask) => ask.what === 'rows');
    rows.forEach(({ range, was }) => assert.equal(range.start, Math.max(0, was.start - LIMIT)));
    assert.equal(rows.length, 7);
  });

  await test(`a quick way down comes to the end, always with rows in view (${way})`, async () => {
    await reading({ start: 0, end: 60 }, 30);
    let most = 0;
    for (let turn = 0; turn < 60 && (await part()).end < 200; turn += 1) {
      await toEdge('bottom');
      await rest();
      await covers('on the way');
      const { start, end } = await part();
      most = Math.max(most, end - start);
    }
    assert.equal((await part()).end, 200);
    assert.ok(most < 90, `${most} rows at once`);
  });

  await test(`a jump to other rows fills the view around them (${way})`, async () => {
    await reading({ start: 140, end: 200 }, 170);
    // Three rows, fewer than the view is high.
    await page.evaluate(() => window.paging.mountRows({ start: 40, end: 43 }));
    await rest();
    const { start, end } = await part();
    assert.ok(start <= 40 && end >= 43, `${start} to ${end}`);
    assert.ok((await stands())[41], 'the row itself has gone');
    await covers('after the jump');
    // A jump to enough of them asks for nothing.
    await reading({ start: 140, end: 200 }, 170, 100, { deaf: true });
    await page.evaluate(() => {
      window.paging.mountRows({ start: 40, end: 100 });
      window.paging.putRow(70, 100);
    });
    await rest();
    assert.deepEqual(await part(), { start: 40, end: 100 });
  });

  await test(`too few rows are filled up as the list opens (${way})`, async () => {
    await open(given, { start: 100, end: 102 }, 0, strict);
    await rest();
    await covers('once open');
    const { start, end } = await part();
    assert.ok(end - start < 90, `${end - start} rows`);
  });

  await test(`an empty list asks at both ends and stays empty (${way})`, async () => {
    await open({ ...given, count: 0 }, { start: 0, end: 0 }, 0, strict);
    await rest();
    const asked = what(await asks());
    assert.deepEqual([...new Set(asked)].sort(), ['newer', 'older']);
    assert.equal(asked.length, strict ? asked.length : 2);
    assert.ok(asked.length <= 4, asked.join());
    // The first rows come.
    await change({ count: 5 }, { start: 0, end: 5 });
    await rest();
    assert.deepEqual(await part(), { start: 0, end: 5 });
  });

  await test(`what is asked for in vain is not asked for again and again (${way})`, async () => {
    await reading({ start: 60, end: 120 }, 90);
    await change({ deaf: true });
    await putRow(60, 30);
    await rest();
    await rest();
    assert.deepEqual(what(await asks()), ['rows']);
    assert.deepEqual(await part(), { start: 60, end: 120 });
  });

  await test(`another list in its place is looked at anew (${way})`, async () => {
    await reading({ start: 0, end: 60 }, 30);
    await toEdge('top');
    await rest();
    await forget();
    await change({ listener: 'two' });
    await rest();
    const asked = await asks();
    assert.ok(asked.length > 0, 'the end in view was not asked for');
    assert.deepEqual(
      [...new Set(asked.map((ask) => `${ask.listener} ${ask.what}`))],
      ['two older']
    );
  });

  await test(`a list that was left asks for nothing any more (${way})`, async () => {
    await reading({ start: 60, end: 120 }, 90);
    const asked = await page.evaluate(async () => {
      const { paging } = window;
      paging.putRow(60, 30);
      paging.leave();
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
      paging.check();
      return paging.asks.length;
    });
    assert.equal(asked, 0);
  });

  await test(`a position told late is not taken for where the view is (${way})`, async () => {
    // Late: nothing is asked for, whatever is seen, until the page says so.
    await reading({ start: 60, end: 120 }, 90);
    await page.evaluate(() => {
      Object.assign(window.paging.place, { late: true, unsure: true });
      window.paging.putRow(60, 30);
    });
    await rest();
    assert.deepEqual(await asks(), []);
    await page.evaluate(() => {
      Object.assign(window.paging.place, { late: false, unsure: false });
      window.paging.check();
    });
    await rest();
    assert.deepEqual(what(await asks()), ['rows']);
    // Unsure, but right by now: what is there counts.
    await reading({ start: 60, end: 120 }, 90);
    await page.evaluate(() => {
      window.paging.place.unsure = true;
      window.paging.putRow(60, 30);
    });
    await rest();
    assert.equal((await part()).start, 60 - LIMIT);
  });
};

for (const strict of [false, true])
  for (const [way, given] of WAYS) await cases(`${way}${strict ? ', strict' : ''}`, given, strict);

await test('where the page keeps the place, the helper never moves the view', async () => {
  await open({ keeps: 'nobody', deaf: true }, { start: 20, end: 80 }, 0);
  await putRow(50, 100);
  await rest();
  await change({ deaf: false });
  const moves = await page.evaluate(async () => {
    const { paging } = window;
    const list = paging.scroller();
    const noted = [];
    for (const name of ['scrollTo', 'scrollBy', 'scroll']) {
      const plain = list[name].bind(list);
      list[name] = (...args) => {
        noted.push(name);
        plain(...args);
      };
    }
    paging.putRow(20, 30);
    const at = list.scrollTop;
    await paging.rest();
    return { noted, by: list.scrollTop - at, start: paging.part().start };
  });
  assert.deepEqual(moves, { noted: [], by: 0, start: 0 });
});

await browser.close();
if (failed.length) {
  console.error(`timeline-paging: ${failed.length} failed, ${passed} passed`);
  process.exit(1);
}
console.log(`timeline-paging: all ${passed} passed`);
