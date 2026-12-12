// The journal in the desktop app, whose backend keeps it: nothing of a
// message goes to the webview's database, a file in the clear, and what an
// earlier version wrote there is taken along and the database deleted.
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';

const SECRET = 'what nobody may read on disk';
const ACCOUNT = '@ann:example.org';
const DEVICE = 'DEVICE';

const stored = new Map<string, string>();
const storage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, String(value)),
  removeItem: (key: string) => stored.delete(key),
  clear: () => stored.clear(),
  key: (index: number) => [...stored.keys()][index] ?? null,
  get length() {
    return stored.size;
  },
};

// The backend's journal, as `page_journal.rs` keeps it.
type Change = { place: 'records' | 'retired' | 'files'; key: string; value: string | null };
const kept = {
  records: new Map<string, string>(),
  retired: new Map<string, string>(),
  files: new Map<string, Uint8Array[]>(),
};
let refuse: string | undefined;
/** How often the page said that nothing it needs is left in the webview. */
let saidMoved = 0;
const backend: Record<string, (args: never, options?: never) => unknown> = {
  page_storage_load: () => [],
  page_journal_load: () => ({
    records: [...kept.records],
    retired: [...kept.retired],
    files: [...kept.files.keys()],
  }),
  page_journal_put_part: (bytes: Uint8Array, options: { headers: Record<string, string> }) => {
    const file = decodeURIComponent(options.headers['dirac-journal-file']);
    const part = Number(options.headers['dirac-journal-part']);
    if (part === 0) kept.files.set(file, []);
    const parts = kept.files.get(file);
    assert.equal(parts?.length, part, 'parts come in order');
    parts?.push(bytes);
  },
  page_journal_moved: () => {
    saidMoved += 1;
  },
  page_journal_part: ({ file, part }: { file: string; part: number }) =>
    new Uint8Array(kept.files.get(file)?.[part] ?? []).buffer,
  page_journal_apply: ({ changes }: { changes: Change[] }) => {
    changes.forEach(({ place, key, value }) => {
      if (value === null) kept[place].delete(key);
      else if (place !== 'files') kept[place].set(key, value);
      else assert.fail('a file is written in parts');
    });
  },
} as never;

Object.assign(globalThis, {
  window: globalThis,
  localStorage: storage,
  addEventListener: () => undefined,
  __TAURI_INTERNALS__: {
    invoke: async (command: string, args: never, options: never) => {
      const name = command.slice(command.indexOf('|') + 1);
      if (name === refuse) throw new Error('refused');
      return backend[name]?.(args, options);
    },
  },
});

const databases = async () => (await indexedDB.databases()).map(({ name }) => name);

type Journal = typeof import('./journal');
let pages = 0;
/** The page, started anew. */
const openPage = (): Promise<Journal> => {
  pages += 1;
  return import(`./journal.ts?page=${pages}`);
};

const submit = (
  page: Journal,
  entryId: string,
  blobs: Blob[],
  rest: { signIn?: string; createdAt?: number } = {}
) =>
  page.putJournalRecord(
    page.newJournalRecord(ACCOUNT, DEVICE, entryId, {
      kind: 'media',
      roomId: '!room:example.org',
      createdAt: Date.now(),
      txnIds: blobs.map((_, index) => `txn-${entryId}-${index}`),
      issued: 0,
      files: blobs.map((blob, index) => ({
        id: `file-${index}`,
        blob,
        name: `file-${index}.txt`,
        type: 'text/plain',
        metadata: { markedAsSpoiler: false },
      })),
      ...rest,
    })
  );
const text = (content: string) => new Blob([content], { type: 'text/plain' });
const contentsOf = (record: { files: { blob?: Blob }[] }) =>
  Promise.all(record.files.map((file) => file.blob?.text()));

test('what an earlier version wrote to the webview is taken along, and its database goes', async () => {
  const earlier = await openPage();
  await submit(earlier, 'earlier', [text(SECRET), text('second')]);
  await earlier.markJournalIssued(ACCOUNT, 'earlier', 1);
  await earlier.purgeSignIn('@bob:example.org', 'ended');
  await earlier.releaseJournalRecords(ACCOUNT, () => false);
  assert.ok((await databases()).includes('dirac-submissions'));

  const { installPageStorage } = await import('../../../backend/pageStorage');
  await installPageStorage();
  const page = await openPage();

  // A move the backend refuses loses nothing, and is made again.
  refuse = 'page_journal_apply';
  await assert.rejects(page.takeJournalRecords(ACCOUNT, DEVICE));
  assert.ok((await databases()).includes('dirac-submissions'));
  refuse = undefined;
  assert.equal(saidMoved, 0, 'the host must not delete what has not moved');

  const [record] = await page.takeJournalRecords(ACCOUNT, DEVICE);
  assert.equal(record.entryId, 'earlier');
  assert.equal(record.issued, 1);
  assert.deepEqual(await contentsOf(record), [undefined, 'second']);
  assert.ok(kept.retired.has('ended'));
  assert.ok(!(await databases()).includes('dirac-submissions'));
  assert.equal(saidMoved, 1);
  await page.deleteJournalRecord(ACCOUNT, 'earlier');
  assert.equal(kept.records.size + kept.files.size, 0);
});

test('a submission is kept by the backend alone, whole, until it is handed over', async () => {
  const { PART_BYTES } = await import('./journalStore');
  const page = await openPage();
  const large = new Blob(['a'.repeat(PART_BYTES), 'end'], { type: 'text/plain' });
  const exact = new Blob(['b'.repeat(PART_BYTES)]);
  await submit(page, 'whole', [large, exact, text(''), text(SECRET)]);
  assert.ok(!(await databases()).includes('dirac-submissions'), 'nothing goes to the webview');
  assert.ok(![...kept.records.values()].some((value) => value.includes(SECRET)));

  // The app starts again: the tab that wrote it is gone.
  await page.releaseJournalRecords(ACCOUNT, () => false);
  const next = await openPage();
  const [record] = await next.takeJournalRecords(ACCOUNT, DEVICE);
  const contents = await contentsOf(record);
  assert.equal(contents[0], await large.text());
  assert.equal(contents[1], await exact.text());
  assert.deepEqual(contents.slice(2), ['', SECRET]);
  assert.equal(record.files[0].blob?.type, 'text/plain');

  await next.markJournalIssued(ACCOUNT, 'whole', 3);
  assert.equal(kept.files.size, 1, 'what is handed over goes');
  await next.deleteJournalRecord(ACCOUNT, 'whole');
  assert.equal(kept.records.size + kept.files.size, 0);
});

test('a file whose record was never written goes at the next start', async () => {
  const page = await openPage();
  refuse = 'page_journal_apply';
  await assert.rejects(submit(page, 'cut', [text(SECRET)]));
  refuse = undefined;
  assert.equal(kept.files.size, 1);
  assert.deepEqual(await page.takeJournalRecords(ACCOUNT, DEVICE), []);
  assert.equal(kept.files.size, 0);
});

test('a sign-out deletes what is being sent, and nothing of it is written after', async () => {
  const page = await openPage();
  await submit(page, 'signed-in', [text(SECRET)], { signIn: 'one' });
  // Asked one after the other, without waiting: each runs on what the last left.
  const out = page.purgeSignIn(ACCOUNT, 'one');
  const late = submit(page, 'late', [text(SECRET)], { signIn: 'one' });
  await Promise.all([out, late]);
  assert.equal(kept.records.size + kept.files.size, 0);
});
