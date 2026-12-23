import test from 'node:test';
import assert from 'node:assert/strict';
import type { Mentions } from '../../backend/protocol.gen';
import {
  FetchMentions,
  MentionScan,
  blockedStamp,
  blockedUnion,
  coverRange,
  emptyScan,
  ScanStep,
  forgetFound,
  mergeCovered,
  oneAtATime,
  runScan,
  scanUntilFound,
  takePage,
  unblockedSince,
  withLoaded,
} from './mentionScan';

/**
 * A room's history as `room.mentions` pages it, newest first: event `n` is
 * `$e<n>`, sent at `n`, and mentions the user when `mentions(n)` says so.
 * Tokens are the index to go on from.
 */
const history = (count: number, mentions: (n: number) => boolean) => {
  let events = Array.from({ length: count }, (_, index) => count - index);
  let names: string[] = [];
  const calls: Array<{ from?: string; until?: string; limit: number }> = [];
  let failAt: number | undefined;
  let emptyAt: Set<string> = new Set();
  const fetch: FetchMentions = async (page) => {
    calls.push(page);
    if (failAt !== undefined && calls.length === failAt) throw new Error('the homeserver failed');
    const start = page.from === undefined ? 0 : Number(page.from);
    if (page.from !== undefined && emptyAt.has(page.from)) {
      emptyAt = new Set([...emptyAt].filter((token) => token !== page.from));
      return {
        found: [],
        scanned: 0,
        undecryptable: 0,
        reached: false,
        end: page.from === '0' ? undefined : `${start}`,
        changed: [],
        names,
      } satisfies Mentions;
    }
    const slice = events.slice(start, start + page.limit);
    const stop = page.until === undefined ? -1 : slice.indexOf(Number(page.until.slice(2)));
    const looked = stop === -1 ? slice : slice.slice(0, stop);
    const next = start + looked.length;
    return {
      found: looked.filter(mentions).map((n) => ({ eventId: `$e${n}`, ts: n })),
      scanned: looked.length,
      undecryptable: 0,
      newest: looked.length > 0 ? `$e${looked[0]}` : undefined,
      oldestTs: looked.length > 0 ? looked[looked.length - 1] : undefined,
      end: stop !== -1 || next >= events.length ? undefined : `${next}`,
      reached: stop !== -1,
      changed: [],
      names,
    } satisfies Mentions;
  };
  return {
    fetch,
    calls,
    /** New messages arrive at the newest end. */
    arrive: (more: number) => {
      const top = events[0] ?? 0;
      events = [...Array.from({ length: more }, (_, index) => top + more - index), ...events];
    },
    rename: (to: string[]) => {
      names = to;
    },
    failOnCall: (call: number) => {
      failAt = call;
    },
    emptyOnce: (token: string) => {
      emptyAt.add(token);
    },
  };
};

const ids = (scan: MentionScan) => scan.found.map((found) => found.eventId);
const run = (scan: MentionScan, fetch: FetchMentions, budget: number, extend = true) =>
  runScan(scan, fetch, { budget, extend, active: () => true });

test('a first scan reads the newest page and goes deeper only as far as its budget', async () => {
  const room = history(50, (n) => n % 10 === 0);
  const scan = emptyScan();
  const first = await run(scan, room.fetch, 20);
  assert.deepEqual(ids(scan), ['$e50', '$e40']);
  assert.equal(scan.scanned, 20);
  assert.equal(scan.topEventId, '$e50');
  assert.equal(first.hasMore, true);
  const rest = await run(scan, room.fetch, 100);
  assert.deepEqual(ids(scan), ['$e50', '$e40', '$e30', '$e20', '$e10']);
  assert.equal(scan.scanned, 50, 'every event looked at once');
  assert.equal(rest.hasMore, false);
});

test('a reopen with nothing new asks one page and finds the same', async () => {
  const room = history(30, (n) => n % 10 === 0);
  const scan = emptyScan();
  await run(scan, room.fetch, 100);
  const before = room.calls.length;
  const again = await run(scan, room.fetch, 100, false);
  assert.equal(room.calls.length - before, 1);
  assert.deepEqual(room.calls[room.calls.length - 1], {
    from: undefined,
    until: '$e30',
    limit: 100,
  });
  assert.equal(again.moved, false);
  assert.equal(scan.scanned, 30);
});

test('messages that arrived over more than one page heal the gap over two scans', async () => {
  // Every fifth message after the first ten mentions the user.
  const room = history(10, (n) => n > 10 && n % 5 === 0);
  const scan = emptyScan();
  await run(scan, room.fetch, 100);
  room.arrive(30);
  await run(scan, room.fetch, 12, false);
  assert.ok(scan.healToken, 'the gap is not bridged yet');
  assert.equal(scan.topEventId, '$e10', 'the range keeps its old top until the gap closes');
  await run(scan, room.fetch, 100, false);
  assert.equal(scan.healToken, undefined);
  assert.equal(scan.topEventId, '$e40');
  assert.deepEqual(ids(scan), ['$e40', '$e35', '$e30', '$e25', '$e20', '$e15']);
  assert.equal(scan.scanned, 40, 'each new message looked at once');
});

test('an event to stop at that never comes is history to its start', async () => {
  const room = history(15, (n) => n === 3);
  const scan = { ...emptyScan(), topEventId: '$gone', names: [] };
  const result = await run(scan, room.fetch, 100);
  assert.equal(result.hasMore, false);
  assert.deepEqual(ids(scan), ['$e3']);
});

test('a failure halfway keeps what the pages before it found, and the next scan goes on', async () => {
  const room = history(40, (n) => n % 10 === 0);
  const scan = emptyScan();
  await run(scan, room.fetch, 25);
  // The look at what is new answers; going deeper then fails.
  room.failOnCall(3);
  const kept: MentionScan[] = [];
  await assert.rejects(
    runScan(scan, room.fetch, {
      budget: 100,
      extend: true,
      active: () => true,
      progress: (current) => kept.push({ ...current }),
    }),
    /the homeserver failed/
  );
  assert.deepEqual(ids(kept[kept.length - 1]), ['$e40', '$e30', '$e20']);
  assert.equal(kept[kept.length - 1].tailToken, '25');
  const next = { ...kept[kept.length - 1] };
  await run(next, room.fetch, 100);
  assert.deepEqual(ids(next), ['$e40', '$e30', '$e20', '$e10']);
  assert.equal(next.scanned, 40);
});

test('an empty page with more behind it is not the start of the history', async () => {
  const room = history(30, (n) => n === 1);
  const scan = emptyScan();
  await run(scan, room.fetch, 10, false);
  room.emptyOnce('10');
  const result = await run(scan, room.fetch, 100);
  assert.equal(result.hasMore, false);
  assert.deepEqual(ids(scan), ['$e1']);
});

test('a scan stops after so many pages, however many come back empty', async () => {
  let calls = 0;
  const fetch: FetchMentions = async ({ from }) => {
    calls += 1;
    return {
      found: [],
      scanned: from === undefined ? 1 : 0,
      undecryptable: 0,
      newest: from === undefined ? '$top' : undefined,
      reached: false,
      end: `t${calls}`,
      changed: [],
      names: [],
    };
  };
  const result = await run(emptyScan(), fetch, 10_000);
  assert.equal(calls, 10);
  assert.equal(result.hasMore, true);
});

test('another name starts the scan over', async () => {
  const room = history(20, (n) => n === 5);
  room.rename(['Alex']);
  const scan = emptyScan();
  await run(scan, room.fetch, 100);
  assert.deepEqual(scan.names, ['Alex']);
  room.rename(['Sam']);
  const before = room.calls.length;
  await run(scan, room.fetch, 100, false);
  assert.deepEqual(scan.names, ['Sam']);
  assert.equal(scan.scanned, 20, 'counted again from the start');
  // The look at what is new found another name, so the history is read anew.
  assert.deepEqual(room.calls[before + 1], { from: undefined, until: undefined, limit: 99 });
});

test('what pages found merges the same in any order', () => {
  const page = (found: Array<[string, number]>, changed: string[] = []): Mentions => ({
    found: found.map(([eventId, ts]) => ({ eventId, ts })),
    scanned: found.length,
    undecryptable: 0,
    reached: false,
    changed,
    names: [],
  });
  const newerFirst = emptyScan();
  takePage(newerFirst, page([['$b', 2]], ['$a']));
  takePage(newerFirst, page([['$a', 1]]));
  const olderFirst = emptyScan();
  takePage(olderFirst, page([['$a', 1]]));
  takePage(olderFirst, page([['$b', 2]], ['$a']));
  assert.deepEqual(ids(newerFirst), ['$b', '$a']);
  assert.deepEqual(ids(olderFirst), ['$b', '$a']);
  // Either way, a page that changed something says to read again.
  assert.equal(newerFirst.changes, 1);
  assert.equal(olderFirst.changes, 1);
  forgetFound(newerFirst, '$a');
  assert.deepEqual(ids(newerFirst), ['$b']);
});

test('an empty first page with more behind it moves where the next batch starts', async () => {
  const calls: Array<string | undefined> = [];
  const fetch: FetchMentions = async ({ from }) => {
    calls.push(from);
    if (from === undefined) {
      return {
        found: [],
        scanned: 0,
        undecryptable: 0,
        reached: false,
        end: 'a',
        changed: [],
        names: [],
      };
    }
    return {
      found: [{ eventId: '$e1', ts: 1 }],
      scanned: 1,
      undecryptable: 0,
      newest: '$e1',
      oldestTs: 1,
      reached: false,
      changed: [],
      names: [],
    };
  };
  const scan = emptyScan();
  const first = await run(scan, fetch, 10, false);
  assert.equal(first.moved, true);
  const second = await run(scan, fetch, 10);
  assert.deepEqual(calls, [undefined, 'a'], 'the second batch goes on from the first');
  assert.deepEqual(ids(scan), ['$e1']);
  assert.equal(second.hasMore, false);
});

test('a name that changes while the history is paged starts the scan over', async () => {
  const room = history(20, (n) => n === 5);
  let renamedOnce = false;
  const fetch: FetchMentions = async (page) => {
    const result = await room.fetch(page);
    if (page.from === '5' && !renamedOnce) {
      renamedOnce = true;
      return { ...result, names: ['Sam'] };
    }
    return result;
  };
  const scan = emptyScan();
  await run(scan, fetch, 5, false);
  const before = room.calls.length;
  await run(scan, fetch, 100);
  // The head probe, the renamed tail page, then the history read anew.
  const again = room.calls[before + 2];
  assert.deepEqual([again.from, again.until], [undefined, undefined]);
  assert.equal(scan.scanned, 20, 'counted again from the start, each event once');
  assert.deepEqual(ids(scan), ['$e5']);
});

test('the places passed before a rename are no circle after it', async () => {
  let renamed = false;
  const fetch: FetchMentions = async ({ from }) => {
    const at = Number(from ?? 0);
    renamed ||= at === 3;
    return {
      found: [],
      scanned: 1,
      undecryptable: 0,
      reached: false,
      end: at < 5 ? `${at + 1}` : undefined,
      changed: [],
      names: renamed ? ['Sam'] : ['Samantha'],
    };
  };
  const scan = emptyScan();
  const { hasMore } = await run(scan, fetch, 100);
  assert.equal(hasMore, false);
  assert.equal(scan.scanned, 6);
});

const autoScan = { smallest: 100, largest: 1500, slowMs: 4000 };

test('scanning until a mention is found, turned on while a scan runs, waits for it', async () => {
  let runs = 0;
  let release: () => void = () => undefined;
  // Asked for a batch, it ignores its size.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars, no-unused-vars
  const loadMore = oneAtATime(async (batch: number): Promise<ScanStep> => {
    runs += 1;
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { moved: false, found: false, hasMore: true };
  });
  const clicked = loadMore(100);
  const scanning = scanUntilFound(loadMore, () => true, autoScan);
  release();
  await Promise.all([clicked, scanning]);
  // The scan in flight got nowhere, so the automatic scan stops with it
  // instead of starting another or going round on its result.
  assert.equal(runs, 1);
});

test('scanning until a mention is found grows its batch and stops when it gets nowhere', async () => {
  const batches: number[] = [];
  const steps: ScanStep[] = [
    { moved: true, found: false, hasMore: true },
    { moved: true, found: false, hasMore: true },
    { moved: false, found: false, hasMore: true },
    { moved: true, found: true, hasMore: true },
  ];
  await scanUntilFound(
    async (batch) => {
      batches.push(batch);
      return steps.shift()!;
    },
    () => true,
    autoScan
  );
  assert.deepEqual(batches, [100, 200, 400]);
});

test('scanning until a mention is found looks at so many messages at most', async () => {
  const batches: number[] = [];
  await scanUntilFound(
    async (batch) => {
      batches.push(batch);
      return { moved: true, found: false, hasMore: true };
    },
    () => true,
    { smallest: 100, largest: 1000, slowMs: 4000, most: 2500 }
  );
  assert.deepEqual(batches, [100, 200, 400, 800, 1000]);
});

test('mentions found among the loaded events show with those the scan found', () => {
  assert.deepEqual(
    withLoaded(
      [
        { eventId: '$b', ts: 5 },
        { eventId: '$d', ts: 1 },
      ],
      [
        { eventId: '$a', ts: 9 },
        { eventId: '$b', ts: 5 },
        { eventId: '$c', ts: 3 },
      ]
    ).map((mention) => mention.eventId),
    ['$a', '$b', '$c', '$d']
  );
});

test('a range looked through while someone was blocked is looked through again once they are not', () => {
  const both = blockedStamp(['@b:x', '@a:x']);
  assert.equal(both, blockedStamp(['@a:x', '@b:x']));
  assert.equal(unblockedSince(both, blockedStamp(['@a:x'])), true);
  assert.equal(unblockedSince(blockedStamp(['@a:x']), both), false);
  assert.equal(unblockedSince(both, both), false);
  assert.equal(unblockedSince(undefined, blockedStamp([])), false);
});

test('what a second look finds joins the list down to where it reached, and nothing goes', () => {
  const scan: MentionScan = {
    ...emptyScan(),
    found: [
      { eventId: '$9', ts: 9 },
      { eventId: '$5', ts: 5 },
    ],
    tailToken: 'more',
    oldestScannedTs: 4,
  };
  mergeCovered(scan, [
    { eventId: '$7', ts: 7 },
    { eventId: '$5', ts: 5 },
    { eventId: '$2', ts: 2 },
  ]);
  assert.deepEqual(
    scan.found.map((mention) => mention.eventId),
    ['$9', '$7', '$5']
  );
  // A scan that reached the start of the room takes all it found.
  const whole: MentionScan = { ...emptyScan(), found: [{ eventId: '$9', ts: 9 }] };
  mergeCovered(whole, [{ eventId: '$1', ts: 1 }]);
  assert.deepEqual(
    whole.found.map((mention) => mention.eventId),
    ['$9', '$1']
  );
});

test('a range kept while someone was blocked for a while is looked through again once nobody is', () => {
  // Opened with nobody blocked, someone blocked while it was open, allowed
  // again elsewhere while it was closed.
  const kept = blockedUnion(blockedStamp([]), blockedStamp(['@a:x']));
  assert.equal(unblockedSince(kept, blockedStamp([])), true);
  assert.equal(blockedUnion(undefined, blockedStamp(['@a:x'])), blockedStamp(['@a:x']));
  assert.equal(blockedUnion(blockedStamp(['@b:x']), undefined), blockedStamp(['@b:x']));
});

test('a look through a long range again goes on where it got to, down to the end of the range', async () => {
  // The one mention nobody saw is the oldest of the range.
  let missed: number | undefined;
  const room = history(5000, (n) => n === missed);
  const scan = emptyScan();
  for (let batch = 0; batch < 4; batch += 1) {
    // eslint-disable-next-line no-await-in-loop
    await run(scan, room.fetch, 1000);
  }
  missed = scan.oldestScannedTs;
  assert.ok(missed !== undefined && missed < 2000);
  const blocked = blockedStamp([]);
  const look = (active = () => true) =>
    coverRange(scan, room.fetch, { blocked, budget: 1000, rounds: 2, active });

  const first = await look();
  assert.equal(first.covered, false);
  assert.deepEqual(ids(first.again), []);
  room.calls.length = 0;
  const second = await look();
  assert.equal(second.covered, true);
  assert.deepEqual(ids(second.again), [`$e${missed}`]);
  assert.ok(room.calls.length <= 21, `read again from the top: ${room.calls.length} pages`);
  assert.equal(scan.again, undefined);

  // Under someone blocked who is not now, it lacks what they mentioned.
  scan.again = { scan: { ...emptyScan(), scanned: 7 }, blocked: blockedStamp(['@a:x']) };
  const anew = await look();
  assert.equal(anew.again.scanned, first.again.scanned);
});

test('told so, a scan goes on without a look at what arrived since', async () => {
  const room = history(500, () => false);
  const scan = emptyScan();
  await run(scan, room.fetch, 100);
  await runScan(scan, room.fetch, {
    budget: 100,
    extend: true,
    newest: false,
    active: () => true,
  });
  assert.equal(room.calls.length, 2);
  assert.equal(scan.scanned, 200);
});

test('a scan that is stopped ends with the page under way', async () => {
  const room = history(5000, () => false);
  const scan = emptyScan();
  await runScan(scan, room.fetch, {
    budget: 1000,
    extend: true,
    active: () => room.calls.length < 2,
  });
  assert.equal(room.calls.length, 2);
  assert.equal(scan.scanned, 200);
});

[
  { lead: 0, circle: 2 },
  { lead: 5, circle: 3 },
  { lead: 40, circle: 7 },
].forEach(({ lead, circle }) => {
  test(`a circle of ${circle} places after ${lead} ends the look with a failure`, async () => {
    let asked = 0;
    const fetch: FetchMentions = async ({ from }) => {
      asked += 1;
      assert.ok(asked < 500, 'asked for ever');
      const at = from === undefined ? 0 : Number(from);
      return {
        found: [],
        scanned: 0,
        undecryptable: 0,
        reached: false,
        end: `${at < lead + circle ? at + 1 : lead + 1}`,
        changed: [],
        names: [],
      };
    };
    const scan = emptyScan();
    const step = async (budget: number): Promise<ScanStep> => ({
      found: false,
      ...(await run(scan, fetch, budget)),
    });
    await assert.rejects(
      scanUntilFound(step, () => true, { smallest: 10, largest: 100, slowMs: 1000 }),
      /same place in the history again/
    );
    assert.ok(scan.tailToken !== undefined, 'not taken for the end');
  });
});
