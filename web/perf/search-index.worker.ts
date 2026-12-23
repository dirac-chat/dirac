// The search index benchmark of `backend/index/examples/bench.rs`, in the
// browser: the same synthetic rooms, through the web client's index module
// on the origin's private file system, in a dedicated worker as in the app.
import init, { IndexPool, indexDirectory } from 'dirac-index-web';

const PAGE = 100;
const RUNS = 5;

const scope = globalThis as unknown as {
  postMessage: (message: unknown) => void;
  onmessage: ((event: MessageEvent<{ size: number }>) => void) | null;
};
const log = (value: Record<string, unknown>) => scope.postMessage(value);

const words = (i: number) => {
  if (i % 1000 === 0) return 'rare common bob';
  if (i % 100 === 0) return 'common bob';
  if (i % 2 === 0) return 'common ordinary';
  return 'ordinary';
};

const message = (i: number, size: number) => {
  const text = words(i);
  return {
    message: {
      event_id: `$${i}`,
      room_id: i <= size ? '!room' : '!other',
      sender: `@user${i % 10}:bench`,
      ts: 1_700_000_000_000 + i * 51_840,
      event_type: 'm.room.message',
      kind: 'message',
      thread_root: null,
      reply_to: null,
      body: {
        content: { msgtype: 'm.text', body: `${text} ${String(i).padStart(180, '0')}` },
        text,
        msgtype: 'm.text',
        mentioned: [],
        mentions_me: i % 500 === 0,
        mentions_room: false,
        domains: [],
        has_url: false,
      },
    },
  };
};

type Reply = { page?: { results: unknown[]; next?: string }; count?: number };

/** The bytes of the files in a directory and the directories in it. */
const treeSize = async (dir: FileSystemDirectoryHandle): Promise<number> => {
  let bytes = 0;
  const entries = (dir as unknown as { values(): AsyncIterable<FileSystemHandle> }).values();
  // eslint-disable-next-line no-restricted-syntax
  for await (const entry of entries) {
    bytes +=
      entry.kind === 'file'
        ? (await (entry as FileSystemFileHandle).getFile()).size
        : await treeSize(entry as FileSystemDirectoryHandle);
  }
  return bytes;
};

/** The bytes of a directory of the private file system, by its path. */
const directorySize = async (path: string): Promise<number> => {
  let dir = await navigator.storage.getDirectory();
  // eslint-disable-next-line no-restricted-syntax
  for (const part of path.split('/')) {
    // eslint-disable-next-line no-await-in-loop
    dir = await dir.getDirectoryHandle(part);
  }
  return treeSize(dir);
};

const run = async (size: number) => {
  await init();
  const slot = `bench-${Date.now()}`;
  const pool = await IndexPool.prepare(indexDirectory(slot));
  const db = pool.open(crypto.getRandomValues(new Uint8Array(32)));
  const handle = (op: unknown): Reply => JSON.parse(db.handle(JSON.stringify(op)));
  log({ size });

  const total = size + Math.floor(size / 10);
  const start = performance.now();
  for (let i = 1; i <= total; i += PAGE) {
    const changes = [];
    for (let j = i; j < Math.min(i + PAGE, total + 1); j += 1) changes.push(message(j, size));
    handle({ apply: { changes, heads: [], progress: null, joined: [], seen: 0 } });
  }
  const fill = performance.now() - start;
  log({
    fillMs: Math.round(fill),
    perMessageUs: Math.round((fill * 10000) / total) / 10,
    bytes: await directorySize(indexDirectory(slot)),
  });

  const measure = (label: string, op: () => unknown) => {
    const times: number[] = [];
    let found = 0;
    for (let r = 0; r < RUNS; r += 1) {
      const begin = performance.now();
      const reply = handle(op());
      times.push(performance.now() - begin);
      found = reply.page ? reply.page.results.length : reply.count ?? 0;
    }
    times.sort((a, b) => a - b);
    log({ label, ms: Math.round(times[Math.floor(RUNS / 2)] * 100) / 100, found });
  };
  const filter = (terms: string, extra: Record<string, unknown> = {}) => ({
    rooms: ['!room'],
    terms,
    ...extra,
  });
  const page = (f: Record<string, unknown>, order: string, cursor?: string) => ({
    search: { ...f, order, limit: 20, ...(cursor ? { cursor } : {}) },
  });
  ['rare', 'common', 'absent'].forEach((term) => {
    measure(`page/${term}`, () => page(filter(term), 'newest'));
    measure(`count/${term}`, () => ({ count: filter(term) }));
  });
  measure('page/oldest/common', () => page(filter('common'), 'oldest'));
  measure('page/rank/common', () => page(filter('common'), 'rank'));
  measure('page/rank/rare', () => page(filter('rare'), 'rank'));
  measure('page/two-words', () => page(filter('rare bob'), 'newest'));
  measure('page/sender', () => page(filter('', { senders: ['@user3:bench'] }), 'newest'));
  measure('page/mentions', () => page(filter('', { mentionsMe: true }), 'newest'));
  measure('count/mentions', () => ({ count: filter('', { mentionsMe: true }) }));
  measure('page/both-rooms/rare', () =>
    page(filter('rare', { rooms: ['!room', '!other'] }), 'newest')
  );
  const first = handle(page(filter('common'), 'newest'));
  measure('page/next/common', () => page(filter('common'), 'newest', first.page?.next));

  // Deletion: a redaction batch that removes text is written out of the
  // files at once; one that removes nothing is not.
  let next = 1;
  const redactions = (count: number) => {
    const from = next;
    next += count * 2;
    const changes = [];
    // The messages up to `size` are in "!room".
    for (let n = 0; n < count; n += 1) {
      changes.push({ redaction: { room_id: '!room', event_id: `$${from + n * 2}` } });
    }
    return { apply: { changes, heads: [], progress: null, joined: [], seen: 0 } };
  };
  measure('redact/one', () => redactions(1));
  measure('redact/hundred', () => redactions(100));
  measure('redact/unknown', () => ({
    apply: {
      changes: [{ redaction: { room_id: '!room', event_id: '$unknown' } }],
      heads: [],
      progress: null,
      joined: [],
      seen: 0,
    },
  }));
  // Deleting a whole room, once: the smaller one, then the larger.
  ['!other', '!room'].forEach((room) => {
    const begin = performance.now();
    handle({ forget: { room_id: room } });
    log({ label: `forget/${room}`, ms: Math.round((performance.now() - begin) * 100) / 100 });
  });

  // The pool's files go with the index; the browser context is thrown away.
  db.destroy();
  db.free();
};

scope.onmessage = ({ data }) => {
  run(data.size).then(
    () => log({ done: true }),
    (error: unknown) => log({ error: String(error) })
  );
};
