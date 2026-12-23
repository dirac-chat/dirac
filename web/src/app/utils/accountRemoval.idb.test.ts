// Signs an account out against fake-indexeddb, with another account still
// signed in, and checks what the page saved is gone.
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../backend/protocol.gen';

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
// The avatar channel to other tabs would keep the test process open.
Object.assign(globalThis, {
  window: globalThis,
  localStorage: storage,
  BroadcastChannel: undefined,
});

const summary = (slot: string, account: string, signIn: string): AccountSummary =>
  ({
    slot,
    account,
    userId: account,
    phase: 'ready',
    order: 0,
    signIn,
    deviceId: `DEV${account.slice(1, 2).toUpperCase()}`,
  } as AccountSummary);

type Retired = { account: string; signIn?: string };

/**
 * A backend that lists `accounts`, removes a slot from the list on
 * `accounts.remove` (or lists `after` then) and records its sign-in as
 * retired in the same change, as the registry does.
 */
const fakeBackend = (
  accounts: AccountSummary[],
  removed: string[],
  {
    after,
    retired = [],
    running = [],
  }: {
    after?: (listed: AccountSummary[]) => AccountSummary[];
    retired?: Retired[];
    /** Sign-ins the registry runs that no summary names yet. */
    running?: string[];
  } = {}
) => {
  let listed = accounts;
  let kept = retired;
  return {
    accounts: { all: () => listed },
    kept: () => kept,
    client: {
      request: async (
        method: string,
        params: { account: string; reason?: string; signIn?: string; done?: Retired[] }
      ) => {
        if (method === 'app.state') {
          return {
            retired: kept,
            sessionsLeft: [],
            listedUsers: listed.map((one) => one.account),
            listedSignIns: [
              ...listed.flatMap((one) => (one.signIn === undefined ? [] : [one.signIn])),
              ...running,
            ],
          };
        }
        if (method === 'app.dismissRetired') {
          kept = kept.filter(
            (one) =>
              !params.done?.some(
                (done) => done.account === one.account && done.signIn === one.signIn
              )
          );
          return null;
        }
        removed.push(`${method} ${params.account} ${params.reason} ${params.signIn}`);
        const gone = listed.find((one) => `pending:${one.slot}` === params.account);
        if (gone) {
          kept = [...kept, { account: gone.account, signIn: gone.signIn }];
          listed = after ? after(listed) : listed.filter((one) => one !== gone);
        }
        return { sessionEnded: true, neverReached: false };
      },
    },
  };
};

test('signing out one of two accounts deletes the avatars and pack images saved on this device', async () => {
  const { writeAvatarMedia, readAvatarMedia } = await import('./avatar-media-store');
  const { putPackMedia, getPackMedia } = await import('./pack-media-store');
  const { removeAccount } = await import('./accountRemoval');
  await writeAvatarMedia(
    'https://example.org\n@a:example.org\nmxc://example.org/a',
    new Blob(['a'])
  );
  await putPackMedia('mxc://example.org/pack', new Blob(['p']));
  storage.setItem('dirac_message_cache', '{"$e":{"body":"secret"}}');
  storage.setItem('dirac.packMediaReads', '{"@a:example.org":{"at":1,"media":["mxc://a"]}}');

  const removed: string[] = [];
  const accounts = [
    summary('s1', '@a:example.org', 'sign-in-1'),
    summary('s2', '@b:example.org', 'sign-in-2'),
  ];
  const backend = fakeBackend(accounts, removed);
  await removeAccount(backend as never, '@a:example.org', { signIn: 'sign-in-1' });

  assert.deepEqual(removed, ['accounts.remove pending:s1 user sign-in-1']);
  // What the page kept of it is gone, and the backend told so.
  assert.deepEqual(backend.kept(), []);
  assert.equal(
    (await readAvatarMedia('https://example.org\n@a:example.org\nmxc://example.org/a')).blob,
    undefined
  );
  assert.equal(await getPackMedia('mxc://example.org/pack'), undefined);
  assert.equal(storage.getItem('dirac.packMediaReads'), null);
  // The texts of deleted messages it kept are its own: none is left.
  assert.ok(!(storage.getItem('dirac_message_cache') ?? '').includes('secret'));
});

test('a sign-out of a sign-in that already ended removes nothing', async () => {
  const { removeAccount } = await import('./accountRemoval');
  const removed: string[] = [];
  const accounts = [summary('s1', '@a:example.org', 'sign-in-3')];
  await assert.rejects(
    removeAccount(fakeBackend(accounts, removed) as never, '@a:example.org', {
      signIn: 'sign-in-1',
    }),
    /already ended/
  );
  assert.deepEqual(removed, []);
});

const retiredInJournal = async (): Promise<IDBValidKey[]> => {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('dirac-submissions');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction('retired').objectStore('retired').getAllKeys();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
};

test('a sign-out the backend refuses leaves the sign-in working, and one it takes retires it', async () => {
  const { removeAccount } = await import('./accountRemoval');
  const { isSignInRetired } = await import('../state/signIns');
  const accounts = [summary('s1', '@a:example.org', 'sign-in-4')];
  const refusing = {
    accounts: { all: () => accounts },
    client: {
      request: async () => {
        throw new Error('the account registry did not answer');
      },
    },
  } as never;
  await assert.rejects(
    removeAccount(refusing, '@a:example.org', { signIn: 'sign-in-4' }),
    /did not answer/
  );
  assert.ok(!isSignInRetired('sign-in-4'));
  assert.ok(!(await retiredInJournal()).includes('sign-in-4'));

  await removeAccount(fakeBackend(accounts, []) as never, '@a:example.org', {
    signIn: 'sign-in-4',
  });
  assert.ok(isSignInRetired('sign-in-4'));
  assert.ok((await retiredInJournal()).includes('sign-in-4'));
});

test('a stale sign-out never deletes the messages a later sign-in of the same user queued', async () => {
  const { removeAccount } = await import('./accountRemoval');
  const { newJournalRecord, putJournalRecord, takeJournalRecords } = await import(
    '../state/outbox/journal'
  );
  const account = '@c:example.org';
  const queued = (entryId: string, signIn: string) =>
    newJournalRecord(account, 'DEVC', entryId, {
      signIn,
      kind: 'text',
      roomId: '!room:example.org',
      createdAt: Date.now(),
      txnIds: [`txn-${entryId}`],
      issued: 0,
      files: [],
    } as never);
  await putJournalRecord(queued('old', 'sign-in-old'));
  await putJournalRecord(queued('new', 'sign-in-new'));
  // A tab that still shows the earlier sign-in asks for its removal; the
  // backend refuses it, as the account runs the later one.
  const accounts = [summary('s5', account, 'sign-in-old')];
  const refusing = {
    accounts: { all: () => accounts },
    client: {
      request: async () => {
        throw new Error("not removed: the sign-in it was asked for is not the account's");
      },
    },
  } as never;
  await assert.rejects(
    removeAccount(refusing, account, { signIn: 'sign-in-old' }),
    /not the account's/
  );
  const left = await takeJournalRecords(account, 'DEVC', 'sign-in-new');
  assert.deepEqual(
    left.map((record) => record.entryId),
    ['new']
  );
});

test('removing one of two accounts deletes what it stored per account, and nothing of the other', async () => {
  const { removeAccount } = await import('./accountRemoval');
  const { queryClient } = await import('../state/queryClient');
  const { getCachedMessage } = await import('../plugins/message-cache');
  const A = '@c:example.org';
  const B = '@d:example.org';
  const LOOKALIKE = '@xc:example.org';
  // A historical user ID may hold an `@` of its own.
  const HISTORICAL = '@bridge@c:example.org';
  const perAccount = [
    'closedNavCategories',
    'closedLobbyCategories',
    'navToActivePath',
    'openedSidebarFolder',
    'callPreferences',
    'hiddenMedia',
    'roomNotificationOverrides',
    'spaceRooms',
    'hiddenMediaSyncJoined',
    'last_active_path:',
  ];
  perAccount.forEach((prefix) => {
    storage.setItem(`${prefix}${A}`, '["!room:example.org"]');
    storage.setItem(`${prefix}${B}`, '["!room:example.org"]');
    storage.setItem(`${prefix}${LOOKALIKE}`, '["!room:example.org"]');
    storage.setItem(`${prefix}${HISTORICAL}`, '["!room:example.org"]');
  });
  storage.setItem('dirac-rail-collapsed', JSON.stringify([A, B]));
  storage.setItem(
    'dirac.movedTexts',
    JSON.stringify([
      { id: '1', account: A, from: '!a', to: '!b', text: 'secret', at: Date.now() },
      { id: '2', account: B, from: '!a', to: '!b', text: 'kept', at: Date.now() },
    ])
  );
  storage.setItem('dirac-verify-sign-ins', JSON.stringify({ [A]: 'DEVC', [B]: 'DEVD' }));
  queryClient.setQueryData([A, '!room:example.org', '$event', 'event.raw'], { body: 'secret' });
  queryClient.setQueryData(['inbox-notifications', A, false], [{ body: 'secret' }]);
  queryClient.setQueryData([B, '!room:example.org', '$event', 'event.raw'], { body: 'kept' });

  const accounts = [summary('s3', A, 'sign-in-3'), summary('s4', B, 'sign-in-4')];
  await removeAccount(fakeBackend(accounts, []) as never, A, { signIn: 'sign-in-3' });

  perAccount.forEach((prefix) => {
    assert.equal(storage.getItem(`${prefix}${A}`), null, `${prefix} of the removed account`);
    assert.ok(storage.getItem(`${prefix}${B}`), `${prefix} of the other account stays`);
    assert.ok(storage.getItem(`${prefix}${LOOKALIKE}`), `${prefix} of a lookalike account stays`);
    assert.ok(storage.getItem(`${prefix}${HISTORICAL}`), `${prefix} of a historical user ID stays`);
  });
  assert.deepEqual(JSON.parse(storage.getItem('dirac-rail-collapsed') ?? '[]'), [B]);
  assert.ok(!(storage.getItem('dirac.movedTexts') ?? '').includes('secret'));
  assert.ok((storage.getItem('dirac.movedTexts') ?? '').includes('kept'));
  assert.deepEqual(JSON.parse(storage.getItem('dirac-verify-sign-ins') ?? '{}'), { [B]: 'DEVD' });
  assert.equal(
    queryClient.getQueryData([A, '!room:example.org', '$event', 'event.raw']),
    undefined
  );
  assert.equal(queryClient.getQueryData(['inbox-notifications', A, false]), undefined);
  assert.deepEqual(queryClient.getQueryData([B, '!room:example.org', '$event', 'event.raw']), {
    body: 'kept',
  });
  assert.equal(getCachedMessage(A, '$event'), undefined);
  // Its timers would keep the test process open.
  queryClient.clear();
});

test('a removal never deletes what a later sign-in of the same user stored, and puts back what a failed one took', async () => {
  const { removeAccount } = await import('./accountRemoval');
  const E = '@e:example.org';
  storage.setItem(`closedNavCategories${E}`, '["old"]');
  storage.setItem('dirac-verify-sign-ins', JSON.stringify({ [E]: 'DEVE' }));
  // The backend finishes the removal; before this page goes on, the same
  // user signs in again in another tab and stores its own choices.
  const backend = fakeBackend(
    [summary('s5', E, 'sign-in-5'), summary('s7', '@g:example.org', 'g')],
    [],
    {
      after: (listed) => {
        storage.setItem(`closedNavCategories${E}`, '["new"]');
        storage.setItem(
          `last_active_path:${E}`,
          JSON.stringify({ path: '/home/!new:example.org/', signIn: 'sign-in-new' })
        );
        storage.setItem('dirac-verify-sign-ins', JSON.stringify({ [E]: 'DEVNEW' }));
        return listed.map((one) => (one.account === E ? summary('s8', E, 'sign-in-new') : one));
      },
    }
  );
  await removeAccount(backend as never, E, { signIn: 'sign-in-5' });
  assert.equal(storage.getItem(`closedNavCategories${E}`), '["new"]');
  assert.ok(storage.getItem(`last_active_path:${E}`), "the later sign-in's last room stays");
  assert.deepEqual(JSON.parse(storage.getItem('dirac-verify-sign-ins') ?? '{}'), {
    [E]: 'DEVNEW',
  });

  const F = '@f:example.org';
  storage.setItem(`hiddenMedia${F}`, '["kept"]');
  const refusing = {
    accounts: { all: () => [summary('s6', F, 'sign-in-6'), summary('s7', '@g:example.org', 'g')] },
    client: {
      request: async () => {
        throw new Error('refused');
      },
    },
  } as never;
  await assert.rejects(removeAccount(refusing, F, { signIn: 'sign-in-6' }));
  assert.equal(storage.getItem(`hiddenMedia${F}`), '["kept"]', 'put back');
});

test('a removal after a session ended is checked as an ended session', async () => {
  const { removeAccount } = await import('./accountRemoval');
  const removed: string[] = [];
  const accounts = [
    summary('s1', '@a:example.org', 'sign-in-9'),
    summary('s2', '@b:example.org', 'sign-in-10'),
  ];
  await removeAccount(fakeBackend(accounts, removed) as never, '@a:example.org', {
    signIn: 'sign-in-9',
    ended: true,
  });
  assert.deepEqual(removed, ['accounts.remove pending:s1 sessionEnded sign-in-9']);
});

test('a start deletes what the page kept of the sign-ins the backend retired, and of no listed one', async () => {
  const { sweepRetired } = await import('./accountRemoval');
  const { writeAvatarMedia, readAvatarMedia } = await import('./avatar-media-store');
  const { isSignInRetired } = await import('../state/signIns');
  const { openMessageCache } = await import('../plugins/message-cache');
  openMessageCache();
  // The backend removed @gone while no page ran (a deletion its homeserver
  // confirmed, the app killed right after). The record that names a sign-in
  // still listed, or an account listed before it restored its session, is
  // left alone: nothing proves it is gone.
  const restoring = {
    ...summary('s13', '@restoring:example.org', 'x'),
    signIn: undefined,
    phase: 'restoring',
  } as AccountSummary;
  const backend = fakeBackend([summary('s2', '@kept:example.org', 'sign-in-12'), restoring], [], {
    running: ['sign-in-13'],
    retired: [
      { account: '@gone:example.org', signIn: 'sign-in-11' },
      { account: '@kept:example.org', signIn: 'sign-in-12' },
      { account: '@restoring:example.org', signIn: 'sign-in-13' },
    ],
  });
  storage.setItem(
    'dirac_message_cache',
    JSON.stringify({
      '@gone:example.org|$e1': { body: 'gone secret', sender: '@gone:example.org', ts: 1 },
      '@kept:example.org|$e2': { body: 'kept text', sender: '@kept:example.org', ts: 2 },
    })
  );
  storage.setItem('hiddenMedia@gone:example.org', '["x"]');
  storage.setItem('hiddenMedia@kept:example.org', '["y"]');
  storage.setItem('hiddenMedia@restoring:example.org', '["z"]');
  storage.setItem('last_active_path:@gone:example.org', '{"path":"/home","signIn":"sign-in-11"}');
  await writeAvatarMedia(
    'https://example.org\n@gone:example.org\nmxc://example.org/g',
    new Blob(['g'])
  );

  await sweepRetired(backend as never);

  assert.equal(storage.getItem('hiddenMedia@gone:example.org'), null);
  const texts = storage.getItem('dirac_message_cache') ?? '';
  assert.ok(!texts.includes('gone secret'));
  assert.ok(texts.includes('kept text'));
  assert.equal(storage.getItem('last_active_path:@gone:example.org'), null);
  assert.equal(storage.getItem('hiddenMedia@kept:example.org'), '["y"]');
  assert.equal(storage.getItem('hiddenMedia@restoring:example.org'), '["z"]');
  assert.ok(isSignInRetired('sign-in-11'));
  assert.ok(!isSignInRetired('sign-in-12'));
  assert.ok(!isSignInRetired('sign-in-13'));
  assert.equal(
    (await readAvatarMedia('https://example.org\n@gone:example.org\nmxc://example.org/g')).blob,
    undefined
  );
  // Only what was done is dismissed; the rest waits for a later look.
  assert.deepEqual(backend.kept(), [
    { account: '@kept:example.org', signIn: 'sign-in-12' },
    { account: '@restoring:example.org', signIn: 'sign-in-13' },
  ]);
});

test('the only account deleted and the app killed at once: the next start keeps no text or setting of it', async () => {
  const { sweepRetired } = await import('./accountRemoval');
  const { openMessageCache } = await import('../plugins/message-cache');
  openMessageCache();
  storage.setItem(
    'dirac_message_cache',
    JSON.stringify({
      '@only:example.org|$e1': { body: 'only secret', sender: '@only:example.org', ts: 1 },
    })
  );
  storage.setItem('hiddenMedia@only:example.org', '["x"]');
  storage.setItem('settings', '{"theme":"dark"}');
  // Nothing listed: the backend finished the removal at its start.
  const backend = fakeBackend([], [], {
    retired: [{ account: '@only:example.org', signIn: 'sign-in-31' }],
  });
  await sweepRetired(backend as never);
  assert.ok(!(storage.getItem('dirac_message_cache') ?? '').includes('only secret'));
  assert.equal(storage.getItem('hiddenMedia@only:example.org'), null);
  assert.equal(storage.getItem('settings'), null);
  assert.deepEqual(backend.kept(), []);
});

test('a page that goes on after the last sign-out has the defaults, and writes no old setting back', async () => {
  const { sweepRetired } = await import('./accountRemoval');
  const { settings } = await import('../state/preferences');
  settings.setAll({ clock24: true, keywords: ['tea'] });
  assert.ok((storage.getItem('settings') ?? '').includes('tea'));
  const backend = fakeBackend([], [], {
    retired: [{ account: '@only:example.org', signIn: 'sign-in-32' }],
  });
  await sweepRetired(backend as never);
  assert.equal(settings.get('clock24'), false);
  settings.set('markdown', false);
  assert.deepEqual(JSON.parse(storage.getItem('settings') ?? '{}'), { isMarkdown: false });
});

test("the UI's settings stay when a sign-in began while the last account's data was deleted", async () => {
  const { sweepRetired } = await import('./accountRemoval');
  storage.setItem('settings', '{"theme":"dark"}');
  storage.setItem('hiddenMedia@last:example.org', '["x"]');
  let kept = [{ account: '@last:example.org', signIn: 'sign-in-42' }];
  let asked = 0;
  // Nobody listed when the sweep began; another tab begins a sign-in
  // while it deletes.
  const backend = {
    accounts: { all: () => [] },
    client: {
      request: async (method: string, params: { done?: Retired[] }) => {
        if (method === 'app.state') {
          asked += 1;
          return {
            retired: kept,
            sessionsLeft: [],
            listedUsers: asked === 1 ? [] : ['@new:example.org'],
            listedSignIns: asked === 1 ? [] : ['sign-in-43'],
          };
        }
        if (method === 'app.dismissRetired')
          kept = kept.filter((one) => !params.done?.includes(one));
        return null;
      },
    },
  };
  await sweepRetired(backend as never);
  assert.equal(storage.getItem('hiddenMedia@last:example.org'), null);
  assert.equal(storage.getItem('settings'), '{"theme":"dark"}');
  assert.deepEqual(kept, []);
});

test('a tab with an old list never deletes what belongs to a sign-in the backend lists now, under whatever account', async () => {
  const { sweepRetired } = await import('./accountRemoval');
  const { isSignInRetired } = await import('../state/signIns');
  storage.setItem('hiddenMedia@x:example.org', '["x"]');
  const retired = [{ account: '@x:example.org', signIn: 'sign-in-40' }];
  let kept = retired;
  // This tab lists nobody yet; the backend runs sign-in-40 now, listed
  // under another account key.
  const backend = {
    accounts: { all: () => [] },
    client: {
      request: async (method: string, params: { done?: Retired[] }) => {
        if (method === 'app.state') {
          return {
            retired: kept,
            sessionsLeft: [],
            listedUsers: ['@y:example.org'],
            listedSignIns: ['sign-in-40'],
          };
        }
        if (method === 'app.dismissRetired')
          kept = kept.filter((one) => !params.done?.includes(one));
        return null;
      },
    },
  };
  await sweepRetired(backend as never);
  assert.equal(storage.getItem('hiddenMedia@x:example.org'), '["x"]');
  assert.ok(!isSignInRetired('sign-in-40'));
  assert.deepEqual(kept, retired);
});

test('saved media that could not be deleted keeps the sign-in retired for the next look', async () => {
  const { sweepRetired } = await import('./accountRemoval');
  const { writeAvatarMedia, readAvatarMedia } = await import('./avatar-media-store');
  const key = 'https://example.org\n@m:example.org\nmxc://example.org/m';
  await writeAvatarMedia(key, new Blob(['m']));
  const backend = fakeBackend([], [], {
    retired: [{ account: '@m:example.org', signIn: 'sign-in-41' }],
  });
  const { transaction } = IDBDatabase.prototype;
  IDBDatabase.prototype.transaction = function failing(
    this: IDBDatabase,
    ...args: Parameters<IDBDatabase['transaction']>
  ) {
    const names = [args[0]].flat();
    if (names.includes('used') && args[1] === 'readwrite' && names.length === 3) {
      throw new DOMException('the disk is full', 'QuotaExceededError');
    }
    return transaction.apply(this, args);
  } as IDBDatabase['transaction'];
  try {
    await sweepRetired(backend as never);
  } finally {
    IDBDatabase.prototype.transaction = transaction;
  }
  assert.deepEqual(backend.kept(), [{ account: '@m:example.org', signIn: 'sign-in-41' }]);
  await sweepRetired(backend as never);
  assert.deepEqual(backend.kept(), []);
  assert.equal((await readAvatarMedia(key)).blob, undefined);
});

test("nothing of the page's data goes before the backend removed the sign-in", async () => {
  const { removeAccount } = await import('./accountRemoval');
  const { newJournalRecord, putJournalRecord, takeJournalRecords } = await import(
    '../state/outbox/journal'
  );
  const H = '@h:example.org';
  const draft = `dirac.draft.text:${JSON.stringify(H)} !room:example.org`;
  await putJournalRecord(
    newJournalRecord(H, 'DEVH', 'unsent', {
      signIn: 'sign-in-8',
      kind: 'text',
      roomId: '!room:example.org',
      createdAt: Date.now(),
      txnIds: ['txn-unsent'],
      issued: 0,
      files: [],
    } as never)
  );
  storage.setItem(draft, '"a draft"');
  storage.setItem(`hiddenMedia${H}`, '["kept"]');
  const unsent = async () =>
    (await takeJournalRecords(H, 'DEVH', 'sign-in-8')).map((record) => record.entryId);
  // While the backend is asked, and after it refused: all of it is there.
  const seen: string[][] = [];
  const refusing = {
    accounts: { all: () => [summary('s8', H, 'sign-in-8'), summary('s9', '@i:example.org', 'i')] },
    client: {
      request: async () => {
        seen.push(await unsent());
        assert.equal(storage.getItem(draft), '"a draft"', 'the draft while the backend is asked');
        assert.equal(storage.getItem(`hiddenMedia${H}`), '["kept"]');
        throw new Error("not removed: the sign-in it was asked for is not the account's");
      },
    },
  } as never;
  await assert.rejects(removeAccount(refusing, H, { signIn: 'sign-in-8' }), /not the account's/);
  assert.deepEqual(seen, [['unsent']], 'the unsent message while the backend is asked');
  assert.deepEqual(await unsent(), ['unsent'], 'the unsent message after a refusal');
  assert.equal(storage.getItem(draft), '"a draft"');

  // Taken: then all of it goes.
  await removeAccount(
    fakeBackend([summary('s8', H, 'sign-in-8'), summary('s9', '@i:example.org', 'i')], []) as never,
    H,
    { signIn: 'sign-in-8' }
  );
  assert.deepEqual(await unsent(), []);
  assert.equal(storage.getItem(draft), null);
  assert.equal(storage.getItem(`hiddenMedia${H}`), null);
});
