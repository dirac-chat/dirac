// Drives the real backend (WebAssembly in shared workers) against a real
// homeserver, from two tabs of one browser. Unlike the other suites this one
// needs a homeserver and accounts; see the README.

import './support/ownHosts.mjs';
import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { readFileSync } from 'node:fs';
import { syncGate } from './support/syncGate.mjs';
import { uploadGate } from './support/uploadGate.mjs';

// The version the app's own code greets the backend with, read from the
// generated protocol, so a version bump does not strand this suite.
const PROTOCOL_VERSION = Number(
  /export const PROTOCOL_VERSION = (\d+);/.exec(
    readFileSync(new URL('../src/backend/protocol.gen.ts', import.meta.url), 'utf8')
  )[1]
);

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const upstream = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!upstream || accounts.length < 3) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and three DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

// A bundled engine by name, or an installed browser by channel.
const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const PATIENCE = 60_000;

/** Bounds a Playwright operation that waits for a promise in the page. */
const waitForOperation = async (label, operation) => {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), PATIENCE);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    clearTimeout(timer);
  }
};

// The upload steps run on an account that reaches the homeserver through a
// gate that can hold uploads; the others reach it directly, discovery and
// all.
// Behind it, a gate that can fail that account's encryption sync at one
// position.
const stalls = await syncGate(upstream);
const uploads = await uploadGate(stalls.url);

// A stalled Playwright operation has no rejection stack. Log the operation
// and ask the still-live page what the backend is waiting for, before cleanup.
const watched = new Set();
const pages = new Set();
let lastProgress = Date.now();
const trace = async (label, run) => {
  lastProgress = Date.now();
  const operation = { label, at: lastProgress };
  watched.add(operation);
  console.log(`backend browser: ${label}`);
  try {
    return await run();
  } finally {
    watched.delete(operation);
    lastProgress = Date.now();
  }
};
const stallReport = setInterval(() => {
  const now = Date.now();
  if (now - lastProgress < 45_000) return;
  lastProgress = now;
  const waiting = [...watched].map(({ label, at }) => `${label} for ${now - at}ms`);
  console.error(
    `backend browser still running: ${waiting.join(', ') || 'between traced operations'}`
  );
  pages.forEach((page) => {
    if (page.isClosed()) return;
    let timer;
    Promise.race([
      page.evaluate(() => ({
        document: document.readyState,
        backend: window.backendHarness?.diagnostics(),
      })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('page did not answer the diagnostic request'), 5_000);
      }),
    ])
      .then((state) => console.error(`backend browser page: ${JSON.stringify(state)}`))
      .catch((error) => console.error(`backend browser page: ${error.message}`))
      .finally(() => clearTimeout(timer));
  });
}, 15_000);
stallReport.unref();

/** Opens a tab on the harness page. */
const openTab = async (context, errors) => {
  const page = await context.newPage();
  pages.add(page);
  // Firefox tells the page too of the workers that this suite breaks.
  const note = (text) => {
    if (!text.includes('broken on purpose by a test')) errors.push(text);
  };
  page.on('pageerror', (error) => note(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') note(message.text());
  });
  await trace('load backend harness', () => page.goto(`${base}/tests/backend.html`));
  await trace('backend harness is ready', () =>
    page.waitForFunction(() => window.backendHarness !== undefined)
  );
  return page;
};

const request = (page, method, params, account) =>
  trace(method, () =>
    page.evaluate(([m, p, a]) => window.backendHarness.request(m, p, a), [method, params, account])
  );

/** Removes an account as the user's press does (`removeAsUser`). */
const removeAsUser = (page, account) =>
  trace('accounts.remove', () =>
    page.evaluate((a) => window.backendHarness.removeAsUser(a), account)
  );

const open = (page, stream, params, account) =>
  trace(`open ${stream}`, () =>
    page.evaluate(([s, p, a]) => window.backendHarness.open(s, p, a), [stream, params, account])
  );

/**
 * Waits until the stream's state satisfies `check`, and returns the state.
 * `check` runs in the page, so it can use nothing from this file.
 */
const until = async (page, handle, what, check) => {
  try {
    const result = await trace(`wait for ${what}`, () =>
      page.waitForFunction(
        ([h, source]) => {
          const state = window.backendHarness.read(h);
          // eslint-disable-next-line no-new-func
          return state && new Function('state', `return (${source})(state)`)(state) ? state : false;
        },
        [handle, check.toString()],
        { timeout: PATIENCE }
      )
    );
    return await result.jsonValue();
  } catch (error) {
    const state = await page.evaluate((h) => window.backendHarness.read(h), handle);
    throw new Error(
      `timed out waiting for ${what}; state: ${JSON.stringify(state).slice(0, 2000)}`
    );
  }
};

const login = async (page, account, homeserver = upstream) => {
  const { account: pending } = await request(page, 'accounts.beginLogin', {});
  const info = await request(page, 'auth.discover', { server: homeserver }, pending);
  assert.equal(info.slidingSync, true);
  // A refused login leaves the pending account usable.
  const refused = await request(
    page,
    'auth.loginPassword',
    { server: homeserver, user: account.user, password: 'not the password' },
    pending
  ).then(
    () => undefined,
    (error) => error.message
  );
  // Each homeserver words the refusal its own way; all of them name the
  // password.
  assert.match(refused ?? '', /password/i);
  const loggedIn = await request(
    page,
    'auth.loginPassword',
    { server: homeserver, user: account.user, password: account.password },
    pending
  );
  // The app's stored choice to index, which the app hands every account.
  await request(page, 'search.setIndexing', { enabled: true, onlyIfUnset: true }, loggedIn.account);
  return loggedIn.account;
};

/** Waits for the IndexedDB databases of an account's slot to be deleted. */
const storesGone = async (page, slot) => {
  const prefix = `dirac-${slot}:`;
  // Polled from here: a predicate that returns a promise counts as met at
  // once for `waitForFunction`.
  const deadline = Date.now() + 5_000;
  for (;;) {
    const left = await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
    if (left.every((name) => !name.startsWith(prefix))) return;
    if (Date.now() > deadline) {
      throw new Error(`the stores of ${slot} are still there: ${JSON.stringify(left)}`);
    }
    await page.waitForTimeout(100);
  }
};

const messages = (state) =>
  state.items
    .filter((item) => item.kind === 'event' && item.body.t === 'message')
    .map((item) => item.body.content.body);

/**
 * Searches the account's message index until the bodies found satisfy
 * `check`, and returns them.
 */
const searchUntil = async (page, account, rooms, terms, what, check) => {
  const deadline = Date.now() + PATIENCE;
  for (;;) {
    const found = await request(
      page,
      'search.messages',
      { rooms, terms, order: 'newest', limit: 20 },
      account
    ).then(
      (result) => result.results.map((hit) => hit.event.content?.body),
      (error) => [`error: ${error.message}`]
    );
    if (check(found)) return found;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}; found ${JSON.stringify(found)}`);
    }
    await page.waitForTimeout(250);
  }
};

/** How a name is written in an index directory's name: its bytes in hexadecimal. */
const hex = (text) =>
  Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, '0')).join('');

/**
 * Whether a search index of the slot still has a directory in the tab's
 * origin: a login's (`~<slot>.<name>`, both in hexadecimal) or one from
 * before each login had stores of its own (`<slot>`).
 */
const indexKept = (page, slot) =>
  page.evaluate(
    async ([s, prefix]) => {
      try {
        const root = await navigator.storage.getDirectory();
        const all = await root.getDirectoryHandle('.dirac-search');
        for await (const name of all.keys()) {
          if (name === s || name.startsWith(prefix)) return true;
        }
        return false;
      } catch (error) {
        if (error.name === 'NotFoundError') return false;
        throw error;
      }
    },
    [slot, `~${hex(slot)}.`]
  );

/** Waits for every search index of an account's slot to be deleted. */
const indexGone = async (page, slot, patience = 5_000) => {
  const deadline = Date.now() + patience;
  while (await indexKept(page, slot)) {
    if (Date.now() > deadline) throw new Error(`the search index of ${slot} is still there`);
    await page.waitForTimeout(100);
  }
};

/** The directory `plantIndex` leaves: that of a login the slot no longer has. */
const plantedDirectory = (slot) => `~${hex(slot)}.${hex('left-by-the-suite')}`;

/**
 * Leaves a file in the search index directory of a login of the slot, as an
 * index that could not be deleted would have left one.
 */
const plantIndex = (page, slot) =>
  page.evaluate(async (d) => {
    const root = await navigator.storage.getDirectory();
    const all = await root.getDirectoryHandle('.dirac-search', { create: true });
    const dir = await all.getDirectoryHandle(d, { create: true });
    const file = await dir.getFileHandle('planted-by-the-suite', { create: true });
    const writable = await file.createWritable();
    await writable.write('zqxplantedmark');
    await writable.close();
  }, plantedDirectory(slot));

/** Whether the file `plantIndex` left is still there. */
const plantedKept = (page, slot) =>
  page.evaluate(async (d) => {
    try {
      const root = await navigator.storage.getDirectory();
      const all = await root.getDirectoryHandle('.dirac-search');
      const dir = await all.getDirectoryHandle(d);
      await dir.getFileHandle('planted-by-the-suite');
      return true;
    } catch {
      return false;
    }
  }, plantedDirectory(slot));

/** What the browser's media stores say they keep: the files themselves are
 * in another object store. */
const mediaRecords = (page) =>
  page.evaluate(async () => {
    const stores = (await indexedDB.databases()).filter(({ name }) => name?.endsWith('::media'));
    const records = await Promise.all(
      stores.map(
        ({ name }) =>
          new Promise((resolve, reject) => {
            const opening = indexedDB.open(name);
            opening.onerror = () => reject(opening.error);
            opening.onsuccess = () => {
              const db = opening.result;
              const all = db.transaction('media_metadata').objectStore('media_metadata').getAll();
              all.onerror = () => reject(all.error);
              all.onsuccess = () => {
                db.close();
                resolve(all.result);
              };
            };
          })
      )
    );
    return records.flat();
  });

/** Leaves what an earlier version did in the tab's only account: `pinned`,
 * the record of a file to upload, and one of a file already sent, with no
 * word that such files were swept. */
const plantSentFile = (page, pinned) =>
  page.evaluate(async (record) => {
    const change = (name, store, how) =>
      new Promise((resolve, reject) => {
        const opening = indexedDB.open(name);
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const db = opening.result;
          const done = (value) => {
            db.close();
            resolve(value);
          };
          if (!db.objectStoreNames.contains(store)) {
            done(false);
            return;
          }
          const transaction = db.transaction(store, 'readwrite');
          how(transaction.objectStore(store));
          transaction.onerror = () => reject(transaction.error);
          transaction.oncomplete = () => done(true);
        };
      });
    // The first part of these says whether the file is to be kept (1).
    const unpinned = (key) => [0, ...key.slice(1)];
    const sent = {
      ...record,
      id: `${record.id}-sent`,
      uri: `${record.uri}-sent`,
      content_size: unpinned(record.content_size),
      last_access: unpinned(record.last_access),
      retention: unpinned(record.retention),
    };
    const names = (await indexedDB.databases()).map(({ name }) => name ?? '');
    const media = names.filter((name) => name.endsWith('::media'));
    if (media.length !== 1) throw new Error(`media stores: ${media.join()}`);
    await change(media[0], 'media_metadata', (store) => {
      store.put(record);
      store.put(sent);
    });
    await Promise.all(
      names
        .filter((name) => name.startsWith(media[0].slice(0, -'::media'.length)))
        .map((name) => change(name, 'custom', (store) => store.delete('dirac.sent-files-swept')))
    );
  }, pinned);

/** The names of the search index directories of the slot's logins. */
const loginDirectories = (page, slot) =>
  page.evaluate(async (prefix) => {
    try {
      const root = await navigator.storage.getDirectory();
      const all = await root.getDirectoryHandle('.dirac-search');
      const names = [];
      for await (const name of all.keys()) if (name.startsWith(prefix)) names.push(name);
      return names.sort();
    } catch {
      return [];
    }
  }, `~${hex(slot)}.`);

/**
 * Reads a value the app keeps in its own database, where the index worker
 * reads whether an index is to be deleted; or, given `value`, writes it.
 */
const appValue = (page, key, value = null) =>
  page.evaluate(
    ([k, v]) =>
      new Promise((resolve, reject) => {
        const opening = indexedDB.open('dirac-app', 1);
        opening.onupgradeneeded = () => opening.result.createObjectStore('values');
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const database = opening.result;
          const transaction = database.transaction('values', v === null ? 'readonly' : 'readwrite');
          const values = transaction.objectStore('values');
          const asked = v === null ? values.get(k) : values.put(v, k);
          transaction.oncomplete = () => {
            database.close();
            resolve(v === null ? asked.result ?? null : null);
          };
          transaction.onerror = () => {
            database.close();
            reject(transaction.error);
          };
        };
      }),
    [key, value]
  );

const send = (page, roomId, body, account) =>
  request(
    page,
    'timeline.send',
    { showHidden: false, roomId, focus: { t: 'live' }, content: { msgtype: 'm.text', body } },
    account
  );

try {
  const context = await browser.newContext();
  const errors = [];
  const started = Date.now();

  // First tab: both accounts log in.
  const first = await openTab(context, errors);
  const sharedWorkers = await first.evaluate(() => window.backendHarness.sharedWorkers);
  const hello = await request(first, 'app.hello', { protocolVersion: PROTOCOL_VERSION });
  assert.equal(hello.host, 'web');
  const accountsSub = await open(first, 'accounts', {});
  const slotOf = (state, account) => state.items.find((a) => a.account === account).slot;
  await until(first, accountsSub, 'the account list', (s) => s.status === 'ready');
  const helloMs = Date.now() - started;

  const alice = await login(first, accounts[0]);
  const bob = await login(first, accounts[1]);
  await until(
    first,
    accountsSub,
    'both accounts syncing',
    (s) => s.items.length === 2 && s.items.every((a) => a.phase === 'ready' && a.sync === 'running')
  );

  const aliceRooms = await open(first, 'rooms', {}, alice);
  const { roomId } = await request(
    first,
    'room.create',
    { request: { name: 'Shared workers', invite: [bob], preset: 'public_chat' } },
    alice
  );
  await until(first, aliceRooms, 'the new room', (s) =>
    s.items.some((r) => r.name === 'Shared workers' && r.membership === 'joined')
  );
  await request(first, 'room.join', { idOrAlias: roomId, via: [] }, bob);

  const timelineParams = { roomId, focus: { t: 'live' }, showHidden: false };
  const aliceTimeline = await open(first, 'timeline', timelineParams, alice);
  await send(first, roomId, 'from the first tab', alice);
  await until(first, aliceTimeline, 'the message to be sent', (s) =>
    s.items.some(
      (i) => i.kind === 'event' && i.eventId && i.body.content?.body === 'from the first tab'
    )
  );

  // The message search index: kept in this origin's private file system by
  // a dedicated worker that one tab runs for each account.
  const { roomId: sealedId } = await request(
    first,
    'room.create',
    {
      request: {
        name: 'Sealed',
        invite: [bob],
        preset: 'private_chat',
        initial_state: [
          {
            type: 'm.room.encryption',
            state_key: '',
            content: { algorithm: 'm.megolm.v1.aes-sha2' },
          },
        ],
      },
    },
    alice
  );
  await until(first, aliceRooms, 'the encrypted room', (s) =>
    s.items.some((r) => r.name === 'Sealed' && r.membership === 'joined')
  );
  await request(first, 'room.join', { idOrAlias: sealedId, via: [] }, bob);
  // Bob's own sync has the join before Alice writes: a reply to a sync
  // request sent before the join would show him invited again (the SDK takes
  // it as news on Continuwuity), and the index looks only at joined rooms.
  const bobRooms = await open(first, 'rooms', {}, bob);
  await until(first, bobRooms, "the encrypted room joined in Bob's list", (s) =>
    s.items.some((r) => r.name === 'Sealed' && r.membership === 'joined')
  );
  const sealedParams = { roomId: sealedId, focus: { t: 'live' }, showHidden: false };
  const aliceSealed = await open(first, 'timeline', sealedParams, alice);
  await send(first, sealedId, 'lanterns over the harbor', alice);
  await until(first, aliceSealed, 'the encrypted message to be sent', (s) =>
    s.items.some(
      (i) => i.kind === 'event' && i.eventId && i.body.content?.body?.startsWith('lanterns')
    )
  );
  await searchUntil(first, alice, [sealedId], 'Harbor', 'the indexed message', (found) =>
    found.includes('lanterns over the harbor')
  );
  try {
    await searchUntil(first, bob, [sealedId], 'lanterns', "the message in Bob's index", (found) =>
      found.includes('lanterns over the harbor')
    );
  } catch (error) {
    // Seen only inside the full verification, on Continuwuity: whether Bob
    // is in the room, holds the message (readable or sealed), or has it but
    // not in the index.
    const read = (handle) => first.evaluate((h) => window.backendHarness.read(h), handle);
    const bobSealed = await open(first, 'timeline', sealedParams, bob);
    await first.waitForTimeout(5_000);
    const room = (await read(bobRooms))?.items?.find((r) => r.roomId === sealedId);
    console.log("Bob's room:", JSON.stringify(room ?? null));
    const items = (await read(bobSealed))?.items ?? [];
    console.log(
      "Bob's timeline:",
      JSON.stringify(items.filter((i) => i.kind === 'event').map((i) => i.body)).slice(0, 2_000)
    );
    throw error;
  }
  const searchMs = Date.now() - started;

  // Carol signs in through the gates, for the upload steps.
  const carol = await login(first, accounts[2], uploads.url);
  await request(first, 'room.join', { idOrAlias: roomId, via: [] }, carol);
  const carolTimeline = await open(first, 'timeline', timelineParams, carol);
  const carolSlot = (
    await until(first, accountsSub, 'the slots', (s) => s.items.length === 3)
  ).items.find((a) => a.account === carol).slot;

  // The homeserver fails Carol's encryption sync at its position for good,
  // as Continuwuity does at times right after a join, while Alice's first
  // message in a room Carol just joined goes out: the room key waits at the
  // homeserver behind that position. The backend leaves the position after a
  // few failures, without a request after each, and the message is readable
  // and in Carol's index with nothing sent again.
  const { roomId: stalledId } = await request(
    first,
    'room.create',
    {
      request: {
        name: 'Stalled',
        invite: [carol],
        preset: 'private_chat',
        initial_state: [
          {
            type: 'm.room.encryption',
            state_key: '',
            content: { algorithm: 'm.megolm.v1.aes-sha2' },
          },
        ],
      },
    },
    alice
  );
  await until(first, aliceRooms, 'the stalled room', (s) =>
    s.items.some((r) => r.name === 'Stalled' && r.membership === 'joined')
  );
  await request(first, 'room.join', { idOrAlias: stalledId, via: [] }, carol);
  const carolRooms = await open(first, 'rooms', {}, carol);
  await until(first, carolRooms, "the stalled room joined in Carol's list", (s) =>
    s.items.some((r) => r.name === 'Stalled' && r.membership === 'joined')
  );
  stalls.stall();
  await send(first, stalledId, 'beacons along the jetty', alice);
  await searchUntil(first, carol, [stalledId], 'beacons', "the message in Carol's index", (found) =>
    found.includes('beacons along the jetty')
  ).catch((error) => {
    throw new Error(`${error.message}; ${stalls.refused} requests at the failing position`);
  });
  assert.ok(
    stalls.fresh > 0,
    `the encryption sync left the failing position (${stalls.refused} requests refused at it)`
  );
  // Three failed syncs, each one request in a browser, and the one on its
  // way when the position started to fail.
  assert.ok(stalls.refused <= 5, `${stalls.refused} requests at the failing position`);
  stalls.release();

  // An attachment is in the timeline at once, its file served from the
  // account's worker while the upload is under way (held here).
  uploads.mode = 'hold';
  const picture = Array.from({ length: 5000 }, (_, i) => (i * 7) % 256);
  const stage = (bytes) =>
    first.evaluate(([b, a]) => window.backendHarness.stage(b, 'image/png', a), [bytes, carol]);
  const attach = async (filename, bytes) =>
    request(
      first,
      'timeline.sendAttachment',
      {
        showHidden: false,
        roomId,
        focus: { t: 'live' },
        file: await stage(bytes),
        filename,
        mimeType: 'image/png',
        content: { info: { w: 50, h: 100 }, 'm.mentions': {} },
      },
      carol
    );
  await attach('held.png', picture);
  const echo = await until(first, carolTimeline, "the attachment's local echo", (s) =>
    s.items.some(
      (i) =>
        i.kind === 'event' &&
        i.body.content?.body === 'held.png' &&
        i.body.content?.url?.startsWith('mxc://send-queue.localhost/')
    )
  );
  const local = echo.items.find((i) => i.body?.content?.body === 'held.png');
  assert.equal(local.sendState.t, 'pending');
  // The file went to the gate, which holds it: the item says so.
  const progressed = await until(first, carolTimeline, 'the upload progress', (s) =>
    s.items.some(
      (i) =>
        i.body?.content?.body === 'held.png' &&
        i.sendState?.progress?.total > 0 &&
        i.sendState.progress.current === i.sendState.progress.total
    )
  );
  assert.equal(uploads.seen, 1);
  const { progress } = progressed.items.find((i) => i.body?.content?.body === 'held.png').sendState;
  assert.equal(local.body.content.info.w, 50);
  const served = await first.evaluate(
    ([s, id]) => window.backendHarness.localMedia(s, id),
    [carolSlot, local.body.content.url.split('/').pop()]
  );
  assert.equal(
    served?.error,
    undefined,
    `the local file: ${served?.error}, uploads: ${uploads.seen}`
  );
  assert.deepEqual(served.bytes, picture);
  assert.equal(served.mimeType, 'image/png');
  // The browser's media stores hold the file while it waits, and nothing of
  // it once it is sent: the page never reads a copy there, which a later
  // deletion of the message could miss.
  const filesKept = await mediaRecords(first);
  assert.equal(filesKept.length, 1, 'the file waiting to be uploaded');
  const [pinnedFile] = filesKept;
  uploads.release();
  await until(first, aliceTimeline, 'the attachment to be sent', (s) =>
    s.items.some((i) => i.kind === 'event' && i.eventId && i.body.content?.body === 'held.png')
  );
  assert.deepEqual(await mediaRecords(first), [], 'files kept in the browser once sent');

  // Canceling an upload under way stops its request: the browser closes the
  // connection itself, and the answer says the message was taken back.
  uploads.mode = 'hold';
  const seenBeforeCancel = uploads.seen;
  await attach('cancelled.png', picture);
  const cancelling = await until(first, carolTimeline, 'the upload to cancel', (s) =>
    s.items.some((i) => i.body?.content?.body === 'cancelled.png')
  );
  const deadline = Date.now() + PATIENCE;
  while (uploads.seen === seenBeforeCancel && Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  const abortedBefore = uploads.aborted;
  const { cancelled } = await request(
    first,
    'timeline.cancel',
    {
      showHidden: false,
      roomId,
      focus: { t: 'live' },
      itemId: cancelling.items.find((i) => i.body?.content?.body === 'cancelled.png').id,
    },
    carol
  );
  assert.equal(cancelled, true);
  while (uploads.aborted === abortedBefore && Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  assert.equal(uploads.aborted, abortedBefore + 1, 'the browser abandoned the upload');
  uploads.mode = 'pass';

  // A plain upload (an avatar's) stops the same way when canceled.
  uploads.mode = 'hold';
  const avatarFile = await stage(picture);
  const seenBeforeAvatar = uploads.seen;
  // The error's code is read in the page: Playwright passes on only the
  // message of an error thrown there.
  const avatar = first.evaluate(
    ([p, a]) =>
      window.backendHarness.request('media.upload', p, a).then(
        () => 'uploaded',
        (error) => error.code
      ),
    [{ file: avatarFile, mimeType: 'image/png', progress: 'avatar' }, carol]
  );
  while (uploads.seen === seenBeforeAvatar && Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  const abortedBeforeAvatar = uploads.aborted;
  await request(first, 'media.cancelUpload', { progress: 'avatar' }, carol);
  assert.equal(await avatar, 'cancelled');
  while (uploads.aborted === abortedBeforeAvatar && Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  assert.equal(uploads.aborted, abortedBeforeAvatar + 1, 'the browser abandoned the avatar');
  uploads.mode = 'pass';

  // The progress of an upload comes in steps as the bytes go, not at the
  // end only. The gate slows the body down by reading it slowly, and about
  // 10 MB fit in the sockets' buffers before that holds anything back: the
  // file is larger by enough for several steps after them.
  uploads.mode = 'slow';
  uploads.rate = 1024 * 1024;
  const big = await first.evaluate(
    ([a]) => window.backendHarness.stageSize(16 * 1024 * 1024, 'application/octet-stream', a),
    [carol]
  );
  await request(
    first,
    'media.upload',
    { file: big, mimeType: 'application/octet-stream', progress: 'steps' },
    carol
  );
  const steps = await first.evaluate(() => window.backendHarness.progressOf('steps'));
  const partial = steps.filter((step) => step.current > 0 && step.current < step.total);
  assert.ok(
    new Set(partial.map((step) => step.current)).size >= 3,
    `progress in steps: ${JSON.stringify(steps.slice(0, 20))}`
  );
  uploads.mode = 'pass';

  // Carol is done; the rest is about Alice and Bob.
  await removeAsUser(first, carol);
  await until(first, accountsSub, 'two accounts again', (s) => s.items.length === 2);

  // Second tab: no login, the same workers. It shows the other account.
  const second = await openTab(context, errors);
  const secondAccounts = await open(second, 'accounts', {});
  const seen = await until(
    second,
    secondAccounts,
    'the second tab to see both accounts',
    (s) => s.status === 'ready' && s.items.length === 2 && s.items.every((a) => a.phase === 'ready')
  );
  assert.deepEqual(seen.items.map((a) => a.account).sort(), [alice, bob].sort());

  const bobTimeline = await open(second, 'timeline', timelineParams, bob);
  const bobSaw = await until(second, bobTimeline, 'the first message in the second tab', (s) =>
    s.items.some((i) => i.kind === 'event' && i.body.content?.body === 'from the first tab')
  );
  assert.ok(messages(bobSaw).includes('from the first tab'));

  // A message from the second tab reaches the first without any reload.
  await send(second, roomId, 'from the second tab', bob);
  await until(first, aliceTimeline, 'the second message in the first tab', (s) =>
    s.items.some((i) => i.kind === 'event' && i.body.content?.body === 'from the second tab')
  );

  // The index worker of Alice runs in the first tab. It goes on writing but
  // its answers are lost, and it no longer says it answers: within seconds
  // the tab ends it and starts another, and a search asked meanwhile is told
  // at once that the index is starting again. A message that comes
  // meanwhile is written, and asked again of the next index worker: it is
  // in the index once.
  const holdSlot = slotOf(await until(first, accountsSub, 'the slots', () => true), alice);
  await first.evaluate(
    (slot) => globalThis.diracIndexWorkers.get(slot).postMessage({ t: 'hold' }),
    holdSlot
  );
  const heldAsked = Date.now();
  const heldSearch = await request(
    second,
    'search.messages',
    { rooms: [sealedId], terms: 'lanterns', order: 'newest', limit: 20 },
    alice
  ).then(
    () => 'answered',
    (error) => error.message
  );
  const heldMs = Date.now() - heldAsked;
  assert.match(heldSearch, /starting again/);
  assert.ok(heldMs < 20_000, `a search of a stuck index took ${heldMs} ms`);
  await send(second, sealedId, 'gulls along the pier', bob);
  await until(first, aliceSealed, 'the message while answers are lost', (s) =>
    s.items.some((i) => i.kind === 'event' && i.body.content?.body === 'gulls along the pier')
  );
  await first.waitForTimeout(2_000);

  // The first tab closes; the workers and the second tab carry on.
  await first.close();
  await send(second, roomId, 'after the first tab closed', bob);
  await until(second, bobTimeline, 'a message after the first tab closed', (s) =>
    s.items.some(
      (i) =>
        i.kind === 'event' && i.eventId && i.body.content?.body === 'after the first tab closed'
    )
  );

  // The tab that ran the index workers is gone: this one takes them over,
  // on the same files.
  await send(second, sealedId, 'kites above the dunes', bob);
  await searchUntil(
    second,
    alice,
    [sealedId],
    'kites lanterns',
    'nothing with both words',
    (found) => found.length === 0
  );
  await searchUntil(
    second,
    alice,
    [sealedId],
    '',
    'both encrypted messages after the first tab closed',
    (found) => found.includes('kites above the dunes') && found.includes('lanterns over the harbor')
  );
  const gulls = await searchUntil(
    second,
    alice,
    [sealedId],
    'gulls',
    'the message whose answer was lost',
    (found) => found.includes('gulls along the pier')
  );
  assert.deepEqual(gulls, ['gulls along the pier']);
  assert.equal(
    (await request(second, 'search.count', { rooms: [sealedId], terms: 'gulls' }, alice)).count,
    1
  );

  // An index worker busy with one long request, such as deleting a large
  // room, is not taken for a stuck one: it is still the same worker after
  // longer than a silent one is given, and answers afterwards.
  const stalledWorker = await second.evaluateHandle(
    (slot) => globalThis.diracIndexWorkers.get(slot),
    holdSlot
  );
  await second.evaluate(
    (slot) => globalThis.diracIndexWorkers.get(slot).postMessage({ t: 'stall', ms: 16_000 }),
    holdSlot
  );
  await second.waitForTimeout(20_000);
  assert.ok(
    await second.evaluate(
      ([slot, worker]) => globalThis.diracIndexWorkers.get(slot) === worker,
      [holdSlot, stalledWorker]
    ),
    'a busy index worker was replaced'
  );
  await searchUntil(second, alice, [sealedId], 'gulls', 'the index after a long request', (found) =>
    found.includes('gulls along the pier')
  );

  // An index worker that breaks is replaced, and the next search finds what
  // it had.
  await second.evaluate(
    (slot) => globalThis.diracIndexWorkers.get(slot).postMessage({ t: 'crash' }),
    holdSlot
  );
  await second.waitForTimeout(1_000);
  await searchUntil(second, alice, [sealedId], 'gulls', 'the index after a crash', (found) =>
    found.includes('gulls along the pier')
  );

  const searchParams = { rooms: [sealedId], terms: '', order: 'newest', limit: 20 };
  const indexedRows = async () =>
    (await request(second, 'search.messages', searchParams, alice)).results.map(({ event }) => [
      event.event_id,
      event.content?.body,
    ]);
  const beforeFailure = await indexedRows();
  assert.ok(beforeFailure.length >= 3);
  const breakIndex = () =>
    second.evaluate((slot) => {
      globalThis.diracIndexBreakOnStart = true;
      globalThis.diracIndexWorkers.get(slot).postMessage({ t: 'crash' });
    }, holdSlot);
  const allowIndexStart = () =>
    second.evaluate(() => {
      globalThis.diracIndexBreakOnStart = false;
    });

  // Keep the account worker alive across the reload, with the index lock
  // election left to the reloading tab.
  const keeper = await openTab(context, errors);
  await keeper.evaluate((slot) => {
    const requestLock = navigator.locks.request.bind(navigator.locks);
    navigator.locks.request = (name, ...args) =>
      name === `dirac-index-${slot}` ? new Promise(() => {}) : requestLock(name, ...args);
  }, holdSlot);
  const keeperState = await open(keeper, 'searchIndex', {}, alice);
  await until(
    keeper,
    keeperState,
    'the index in the keeper tab',
    (s) => s.value && !s.value.unavailable
  );

  // An index worker that keeps breaking before opening the index exhausts
  // its immediate retries and reports the failure to the account worker.
  const indexState = await open(second, 'searchIndex', {}, alice);
  await breakIndex();
  await until(second, indexState, 'the index given up', (s) => s.value?.unavailable === 'failed');
  for (const wait of [0, 5_000]) {
    await second.waitForTimeout(wait);
    const failed = await request(
      second,
      'search.messages',
      { rooms: [sealedId], terms: 'gulls', order: 'newest', limit: 20 },
      alice
    ).then(
      () => 'answered',
      (error) => error.message
    );
    assert.match(failed, /could not be opened/, `after ${wait} ms`);
  }

  await until(
    keeper,
    keeperState,
    'the failure in the keeper tab',
    (s) => s.value?.unavailable === 'failed'
  );

  // The same account worker admits the healthy index worker after reload.
  await second.reload();
  await second.waitForFunction(() => window.backendHarness !== undefined);
  const recoveredState = await open(second, 'searchIndex', {}, alice);
  await until(
    keeper,
    keeperState,
    'the index recovered across the reload',
    (s) => s.value && !s.value.unavailable
  );
  assert.deepEqual(await indexedRows(), beforeFailure);
  await keeper.close();

  // This tab also tries after a pause when the immediate retries run out.
  await breakIndex();
  await until(
    second,
    recoveredState,
    'the index waiting to retry',
    (s) => s.value?.unavailable === 'failed'
  );
  await allowIndexStart();
  await until(
    second,
    recoveredState,
    'the index recovered without a reload',
    (s) => s.value && !s.value.unavailable
  );
  assert.deepEqual(await indexedRows(), beforeFailure);

  // An explicit reset while the index has failed still opens a fresh index.
  await breakIndex();
  await until(
    second,
    recoveredState,
    'the index failed before a reset',
    (s) => s.value?.unavailable === 'failed'
  );
  await allowIndexStart();
  await request(second, 'search.reset', { keepPicks: true }, alice);
  await until(
    second,
    recoveredState,
    'the index made again',
    (s) => s.value && !s.value.unavailable
  );
  await request(second, 'search.pickRoom', { roomId: sealedId, picked: true }, alice);
  await searchUntil(second, alice, [sealedId], 'gulls', 'the index made again', (found) =>
    found.includes('gulls along the pier')
  );

  // An index whose file the login's key does not open is told apart from
  // one that could not be started: it cannot be read at any try, no worker
  // is started in its place, and only a reset makes it again.
  const [unreadableDirectory] = await loginDirectories(second, holdSlot);
  assert.ok(unreadableDirectory, 'the index has no directory');
  await second.evaluate(
    (key) =>
      new Promise((resolve, reject) => {
        const opening = indexedDB.open('dirac-app', 1);
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const database = opening.result;
          const transaction = database.transaction('values', 'readwrite');
          const values = transaction.objectStore('values');
          const had = values.get(key);
          had.onsuccess = () => {
            if (!(had.result instanceof Uint8Array)) transaction.abort();
            else values.put(crypto.getRandomValues(new Uint8Array(32)), key);
          };
          transaction.oncomplete = () => {
            database.close();
            resolve(undefined);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error ?? new Error('the index has no key'));
          };
        };
      }),
    `search-key/.dirac-search/${unreadableDirectory}`
  );
  await second.reload();
  await second.waitForFunction(() => window.backendHarness !== undefined);
  const unreadableState = await open(second, 'searchIndex', {}, alice);
  // The app hands every account its stored choice to index when it starts,
  // which a remade index takes; the index cannot take it now.
  await request(second, 'search.setIndexing', { enabled: true, onlyIfUnset: true }, alice).catch(
    () => undefined
  );
  await until(
    second,
    unreadableState,
    'the index told as unreadable',
    (s) => s.value?.unavailable === 'unreadable'
  );
  // Longer than a worker may go without a word before the tab replaces it.
  for (let waited = 0; waited < 14_000; waited += 500) {
    await second.waitForTimeout(500);
    assert.equal(
      (await until(second, unreadableState, 'the index state', () => true)).value?.unavailable,
      'unreadable',
      `after ${waited + 500} ms`
    );
  }
  await assert.rejects(
    request(
      second,
      'search.messages',
      { rooms: [sealedId], terms: 'gulls', order: 'newest', limit: 20 },
      alice
    ),
    /cannot be read/
  );
  assert.deepEqual(await loginDirectories(second, holdSlot), [unreadableDirectory]);
  await request(second, 'search.reset', { keepPicks: true }, alice);
  await until(
    second,
    unreadableState,
    'the unreadable index made again',
    (s) => s.value && !s.value.unavailable
  );
  await request(second, 'search.pickRoom', { roomId: sealedId, picked: true }, alice);
  await searchUntil(
    second,
    alice,
    [sealedId],
    'gulls',
    'the unreadable index made again',
    (found) => found.includes('gulls along the pier')
  ).catch(async (error) => {
    const state = (await until(second, unreadableState, 'the index state', () => true)).value;
    throw new Error(`${error.message}; index ${JSON.stringify(state)}`);
  });

  // Both sessions are still available after the reload.
  let reloaded = await open(second, 'accounts', {});
  await until(
    second,
    reloaded,
    'both accounts after a reload',
    (s) => s.status === 'ready' && s.items.length === 2 && s.items.every((a) => a.phase === 'ready')
  );
  const aliceAgain = await open(second, 'timeline', timelineParams, alice);
  const history = await until(second, aliceAgain, 'the history after a reload', (s) =>
    s.items.some((i) => i.kind === 'event' && i.body.content?.body === 'after the first tab closed')
  );
  assert.deepEqual(messages(history), [
    'from the first tab',
    'held.png',
    'from the second tab',
    'after the first tab closed',
  ]);
  await searchUntil(second, alice, [sealedId], 'dunes', 'the index after a reload', (found) =>
    found.includes('kites above the dunes')
  );

  // A room key export, and the import of it, run their 500,000 rounds of
  // PBKDF2 without stalling the account's worker: a request sent while one
  // runs is answered before it is done. Where the browser is quick enough
  // for the operation to end soon after the request went out, the order
  // tells nothing either way; a stall shows as an answer that waited for an
  // operation that ran on for longer than that.
  console.log('backend browser: exporting and importing room keys');
  const keyRead = second.evaluate(
    async ([account]) => {
      const h = window.backendHarness;
      const pause = () =>
        new Promise((resolve) => {
          setTimeout(resolve, 50);
        });
      const whoami = { method: 'GET', path: '/_matrix/client/v3/account/whoami' };
      // Runs the operation, sends a request while it runs, and says when each
      // ended, in milliseconds from when the request went out.
      const during = async (operation) => {
        /** @type {number} */
        let ended;
        const running = operation().then((reply) => {
          ended = performance.now();
          return reply;
        });
        const independently = async () => {
          await pause();
          const sent = performance.now();
          await h.request('raw.request', whoami, account);
          return { sent, answered: performance.now() - sent };
        };
        const [reply, { sent, answered }] = await Promise.all([running, independently()]);
        return { reply, answered, ended: ended - sent };
      };
      const exported = await during(() =>
        h.request('crypto.exportKeys', { passphrase: 'tide tables' }, account)
      );
      const { data } = exported.reply;
      const bytes = Array.from(new TextEncoder().encode(data));
      const file = await h.stage(bytes, 'text/plain', account);
      const imported = await during(() =>
        h.request('crypto.importKeys', { passphrase: 'tide tables', file }, account)
      );
      return {
        header: data.split('\n')[0],
        imported: imported.reply,
        timings: [
          ['export', exported.answered, exported.ended],
          ['import', imported.answered, imported.ended],
        ],
      };
    },
    [alice]
  );
  const keys = await waitForOperation(
    'room key export/import and the concurrent whoami requests',
    keyRead
  );
  assert.equal(keys.header, '-----BEGIN MEGOLM SESSION DATA-----');
  assert.equal(keys.imported.imported, 0, 'the account has these keys already');
  keys.timings.forEach(([operation, answered, ended]) => {
    assert.ok(
      answered < ended || ended < 250,
      `a request during the ${operation} waited for it: answered after ${answered} ms, ` +
        `the ${operation} ended after ${ended} ms`
    );
  });

  // An export that never answers is given up, and says so: once its key
  // derivation never ends, once its answer never reaches the tab (faults
  // the account's worker puts in its way, in a development build). A
  // request sent meanwhile is answered, and the next export goes through.
  console.log('backend browser: room key exports that never answer');
  const SILENCE_MS = 3_000;
  const exportSlot = slotOf(
    await second.evaluate((h) => window.backendHarness.read(h), reloaded),
    alice
  );
  const givenUp = await waitForOperation(
    'room key exports that never answer',
    second.evaluate(
      async ([account, silenceMs, worker]) => {
        const h = window.backendHarness;
        // The account's worker hears of the fault before the export.
        const arm = (t) =>
          new Promise((resolve) => {
            const channel = new BroadcastChannel('dirac-test-faults');
            channel.onmessage = (event) => {
              const { t: said, what, worker: from } = event.data ?? {};
              if (said !== 'armed' || what !== t || from !== worker) return;
              channel.close();
              resolve();
            };
            channel.postMessage({ t });
          });
        const whoami = { method: 'GET', path: '/_matrix/client/v3/account/whoami' };
        const results = [];
        for (const fault of ['stall-derive', 'drop-export-answer']) {
          // eslint-disable-next-line no-await-in-loop
          await arm(fault);
          const sentAt = performance.now();
          const exported = h
            .requestWithin(silenceMs, 'crypto.exportKeys', { passphrase: 'tide tables' }, account)
            .then(
              () => 'answered',
              (error) => error.code
            );
          const meanwhile = h
            .request('raw.request', whoami, account)
            .then(() => performance.now() - sentAt);
          // eslint-disable-next-line no-await-in-loop
          const [code, answeredAfter] = await Promise.all([exported, meanwhile]);
          results.push({ fault, code, after: performance.now() - sentAt, answeredAfter });
          // eslint-disable-next-line no-await-in-loop
          await arm('disarm');
        }
        const again = await h.request('crypto.exportKeys', { passphrase: 'tide tables' }, account);
        return { results, header: again.data.split('\n')[0] };
      },
      [alice, SILENCE_MS, `dirac-account-${exportSlot}`]
    )
  );
  givenUp.results.forEach(({ fault, code, after, answeredAfter }) => {
    assert.equal(code, 'timeout', `${fault}: the export was not given up`);
    assert.ok(
      // A timer may go off a moment early, as Firefox tells the time.
      after >= SILENCE_MS - 50 && after < 3 * SILENCE_MS,
      `${fault}: given up after ${after} ms`
    );
    assert.ok(
      answeredAfter < SILENCE_MS,
      `${fault}: a request meanwhile waited ${answeredAfter} ms`
    );
  });
  assert.equal(givenUp.header, '-----BEGIN MEGOLM SESSION DATA-----');

  const lockHolder = await context.newPage();
  await lockHolder.goto(`${base}/manifest.json`);
  const pollUntil = async (what, check) => {
    const giveUp = Date.now() + PATIENCE;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() > giveUp) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const queueIndexLock = (lock) =>
    lockHolder.evaluate(async (name) => {
      window.indexLockGranted = undefined;
      navigator.locks.request(
        name,
        () =>
          new Promise((release) => {
            window.indexLockGranted = Date.now();
            window.releaseIndexLock = release;
          })
      );
      const { pending } = await navigator.locks.query();
      return pending.find((l) => l.name === name)?.clientId;
    }, lock);

  // Removal revokes Bob's index when it answers, even if a hung worker and
  // an occupied directory lock keep the files around.
  const bobSlot = slotOf(await until(second, reloaded, 'the slots', () => true), bob);
  await until(
    second,
    await open(second, 'searchIndex', {}, bob),
    "Bob's index to open",
    (s) => s.value && !s.value.unavailable
  );
  const bobDirectories = await loginDirectories(second, bobSlot);
  assert.equal(bobDirectories.length, 1);
  const bobIndex = `.dirac-search/${bobDirectories[0]}`;
  const bobKey = `search-key/${bobIndex}`;
  const bobMarker = `search-deleting/${bobIndex}`;
  assert.ok(await appValue(second, bobKey), "Bob's index has a key before removal");
  assert.ok(await queueIndexLock(`dirac-search-index:${bobIndex}`));
  const hungWorker = await second.evaluateHandle(
    (slot) => globalThis.diracIndexWorkers.get(slot),
    bobSlot
  );
  await second.evaluate((worker) => worker.postMessage({ t: 'hangDeletion' }), hungWorker);
  const removeAsked = Date.now();
  await removeAsUser(second, bob);
  const hungRemoveMs = Date.now() - removeAsked;
  assert.ok(hungRemoveMs < 40_000, `a removal behind a hung deletion took ${hungRemoveMs} ms`);
  assert.equal(await appValue(second, bobKey), null, 'the key survived removal');
  assert.equal(await appValue(second, `session/${bobSlot}`), null, 'the session survived removal');
  assert.equal(await appValue(second, bobMarker), '1', 'the pending deletion was not recorded');
  assert.equal(await indexKept(second, bobSlot), true, 'the lock must keep the revoked files');

  // Hold through the first deletion attempts, including the hung worker's
  // 10 s deadline and the next 10 s wait for the directory lock. Once
  // released, the running app has another turn to finish the deletion.
  await lockHolder.waitForFunction(() => window.indexLockGranted !== undefined);
  await lockHolder.waitForTimeout(22_000);
  const releasedAt = Date.now();
  await lockHolder.evaluate(() => window.releaseIndexLock());
  await indexGone(second, bobSlot, 20_000);
  const indexRemovalMs = Date.now() - releasedAt;
  await pollUntil(
    'the completed deletion record to clear',
    async () => (await appValue(second, bobMarker)) === null
  );
  await until(second, reloaded, 'one account left', (s) => s.items.length === 1);
  await storesGone(second, bobSlot);
  await pollUntil("the removed account's worker and index locks to go", () =>
    second.evaluate(async (slot) => {
      const locks = await navigator.locks.query();
      const names = [`dirac-worker:dirac-account-${slot}`, `dirac-index-${slot}`];
      return ![...locks.held, ...locks.pending].some((lock) => names.includes(lock.name));
    }, bobSlot)
  );
  assert.equal(
    await second.evaluate(
      ([slot, worker]) => globalThis.diracIndexWorkers.get(slot) === worker,
      [bobSlot, hungWorker]
    ),
    true,
    "a new index worker started for the removed account's slot"
  );
  assert.equal(
    await indexKept(second, slotOf(await until(second, reloaded, 'the slots', () => true), alice)),
    true,
    "Alice's search index went with Bob's"
  );

  // A logout deletes the account's stores as well, and the same account
  // signs in again on the slot it leaves, on new stores. The search index
  // of a login is in a directory of its own, under a Web Lock that its
  // index worker holds while it has it open: nothing else opens or deletes
  // it meanwhile, in any tab. A page that runs no backend takes that lock
  // here, as another tab whose index worker hangs would hold it.
  const aliceSlot = slotOf(await until(second, reloaded, 'the slots', () => true), alice);
  const aliceDirectories = await loginDirectories(second, aliceSlot);
  assert.equal(aliceDirectories.length, 1, JSON.stringify(aliceDirectories));
  const aliceIndex = `.dirac-search/${aliceDirectories[0]}`;
  const aliceLock = `dirac-search-index:${aliceIndex}`;
  const holderClient = await queueIndexLock(aliceLock);
  assert.ok(holderClient, 'the page did not queue for the lock behind the open index');
  // The tab reloads, and the page takes the lock its index worker let go.
  // The new index worker waits its own patience for it (20 s), and finds
  // the index busy: not failed, and not a worker that hangs, which the tab
  // would replace. Once the lock is let go, the same worker opens the index.
  const sameWorker = (worker) =>
    second.evaluate(
      ([slot, w]) => globalThis.diracIndexWorkers.get(slot) === w,
      [aliceSlot, worker]
    );
  const busyIndex = async (what) => {
    await second.reload();
    const reloadedAt = Date.now();
    await second.waitForFunction(() => window.backendHarness !== undefined);
    await pollUntil('the lock let go by the closed tab', () =>
      lockHolder.evaluate(() => window.indexLockGranted)
    );
    reloaded = await open(second, 'accounts', {});
    await until(
      second,
      reloaded,
      `the account after a reload (${what})`,
      (s) => s.status === 'ready' && s.items.length === 1 && s.items[0].phase === 'ready'
    );
    const state = await open(second, 'searchIndex', {}, alice);
    // What the index's state said, and whether its worker was replaced, as
    // it went: searches meanwhile may also say the index is starting.
    const went = [];
    let worker;
    const giveUp = Date.now() + PATIENCE;
    for (;;) {
      const now = await second.evaluate(
        ([h, slot]) => ({
          unavailable:
            /** @type {any} */ (window.backendHarness.read(h))?.value?.unavailable ?? null,
          running: globalThis.diracIndexWorkers?.has(slot) ?? false,
        }),
        [state, aliceSlot]
      );
      if (now.running && !worker) {
        worker = await second.evaluateHandle(
          (slot) => globalThis.diracIndexWorkers.get(slot),
          aliceSlot
        );
      }
      const replaced = worker && !(await sameWorker(worker));
      const last = went[went.length - 1];
      if (!last || last.unavailable !== now.unavailable || replaced) {
        went.push({ ms: Date.now() - reloadedAt, unavailable: now.unavailable, replaced });
      }
      if (now.unavailable === 'busy' || now.unavailable === 'failed' || replaced) break;
      if (Date.now() > giveUp) break;
      await second.waitForTimeout(250);
    }
    const busyMs = Date.now() - reloadedAt;
    const story = `${what}: ${JSON.stringify(went)}`;
    assert.equal(went[went.length - 1].unavailable, 'busy', story);
    assert.ok(!went.some((step) => step.replaced), story);
    assert.ok(busyMs >= 15_000 && busyMs < 60_000, story);
    return { state, worker };
  };
  const contended = await busyIndex('an open behind another tab');
  await second.waitForTimeout(5_000);
  assert.equal(await sameWorker(contended.worker), true, 'a busy index worker was replaced');
  assert.notEqual(
    (await until(second, contended.state, 'the index state', () => true)).value?.unavailable,
    'failed'
  );
  await lockHolder.evaluate(() => window.releaseIndexLock());
  await searchUntil(second, alice, [sealedId], 'gulls', 'the index once let go', (found) =>
    found.includes('gulls along the pier')
  );
  assert.equal(await sameWorker(contended.worker), true, 'the index opened in another worker');

  // Keep the worker that already opened Alice's encrypted index. Another
  // tab waits to take its directory lock, delaying physical removal.
  await lockHolder.evaluate(async (name) => {
    window.indexLockGranted = undefined;
    navigator.locks.request(
      name,
      () =>
        new Promise((release) => {
          window.indexLockGranted = Date.now();
          window.releaseIndexLock = release;
        })
    );
  }, aliceLock);
  await pollUntil('the second holder waiting for the open index', () =>
    lockHolder.evaluate(
      async (name) => (await navigator.locks.query()).pending.some((l) => l.name === name),
      aliceLock
    )
  );
  const observer = await openTab(context, errors);
  const oldSession = JSON.parse(await appValue(second, `session/${aliceSlot}`));
  const indexKey = `search-key/${aliceIndex}`;
  const marker = `search-deleting/${aliceIndex}`;
  const oldOp = {
    t: 'op',
    id: 1,
    dir: aliceIndex,
    location: `dirac-${aliceSlot}:${oldSession.stores}`,
    op: JSON.stringify({ search: { rooms: [sealedId], terms: 'gulls', limit: 20 } }),
  };
  const replay = () =>
    second.evaluate(
      ([worker, ask]) =>
        new Promise((resolve, reject) => {
          const channel = new MessageChannel();
          const timer = setTimeout(
            () => reject(new Error('the index worker gave no reply')),
            5_000
          );
          channel.port1.onmessage = ({ data }) => {
            clearTimeout(timer);
            channel.port1.close();
            resolve(data);
          };
          worker.postMessage({ t: 'probe', ask }, [channel.port2]);
        }),
      [contended.worker, oldOp]
    );
  const oldReply = await replay();
  assert.equal(oldReply.ok, true, 'the old worker did not have its index open');
  assert.match(oldReply.reply, /gulls along the pier/);
  const elapsedLogout = Date.now();
  await request(observer, 'auth.logout', {}, alice);
  assert.ok(Date.now() - elapsedLogout < 10_000, 'sign-out waited for index deletion');
  await pollUntil('the retiring worker released its index', () =>
    lockHolder.evaluate(() => window.indexLockGranted)
  );
  assert.equal(await appValue(observer, marker), '1', 'no deletion was recorded');
  assert.equal(await appValue(observer, indexKey), null, 'the old key survived sign-out');
  await assert.rejects(
    request(
      second,
      'search.messages',
      {
        rooms: [sealedId],
        terms: 'gulls',
        order: 'newest',
        limit: 20,
      },
      alice
    )
  );
  assert.equal((await replay()).error, 'unavailable:busy', 'the old worker accepted a replay');
  const retained = await second.evaluate(
    async ([name, text]) => {
      const root = await navigator.storage.getDirectory();
      const search = await root.getDirectoryHandle('.dirac-search');
      const dir = await search.getDirectoryHandle(name);
      let bytes = 0;
      let plaintext = false;
      async function readFiles(folder) {
        for await (const handle of folder.values()) {
          if (handle.kind === 'directory') {
            await readFiles(handle);
          } else {
            const file = await handle.getFile();
            bytes += file.size;
            const contents = await file.text();
            plaintext ||= contents.includes('SQLite format 3') || contents.includes(text);
          }
        }
      }
      await readFiles(dir);
      return { bytes, plaintext };
    },
    [aliceDirectories[0], 'gulls along the pier']
  );
  assert.ok(retained.bytes > 4096, 'the held directory must still contain the real index');
  assert.equal(retained.plaintext, false, 'another tab read the old index in plaintext');
  await storesGone(second, aliceSlot);
  await observer.close();

  const blank = `pending:${aliceSlot}`;
  const loggedOut = await until(
    second,
    reloaded,
    'the blank slot',
    (s) => s.items.length === 1 && s.items[0].phase === 'pending'
  );
  assert.equal(loggedOut.items[0].account, blank);
  // What an index the slot's last account could not delete left behind is
  // not the next login's: it is deleted before that login's index opens.
  await plantIndex(second, aliceSlot);
  await request(second, 'auth.discover', { server: upstream }, blank);
  const startedAgain = Date.now();
  const signedInAgain = await request(
    second,
    'auth.loginPassword',
    { server: upstream, user: accounts[0].user, password: accounts[0].password },
    blank
  );
  assert.equal(signedInAgain.account, alice);
  // Its new stores open at once, not behind the deletion of the old ones.
  const loginAgainMs = Date.now() - startedAgain;
  assert.ok(loginAgainMs < 3_000, `signing in again took ${loginAgainMs} ms`);
  const syncing = await until(
    second,
    reloaded,
    'the account syncing again',
    (s) => s.items.length === 1 && s.items[0].phase === 'ready' && s.items[0].sync === 'running'
  );
  assert.equal(syncing.items[0].account, alice);
  // The app's stored choice to index, handed to the new login once its
  // index has opened.
  await pollUntil('the choice to index taken', () =>
    request(second, 'search.setIndexing', { enabled: true, onlyIfUnset: true }, alice).then(
      () => true,
      (error) => {
        if (/starting again/.test(error.message)) return false;
        throw error;
      }
    )
  );
  await searchUntil(second, alice, [sealedId], 'zqxplantedmark', 'the new index', (found) =>
    found.every((body) => !String(body).startsWith('error'))
  );
  assert.ok(
    (await loginDirectories(second, aliceSlot)).includes(aliceDirectories[0]),
    'replacement login should be able to search while the old directory is held'
  );
  await lockHolder.evaluate(() => window.releaseIndexLock());
  await lockHolder.close();
  await pollUntil(
    'the retiring index removed after releasing the lock',
    async () => !(await loginDirectories(second, aliceSlot)).includes(aliceDirectories[0])
  );
  await pollUntil(
    'the old marker acknowledged',
    async () => (await appValue(second, marker)) === null
  );
  await pollUntil(
    'the other stale index removed',
    async () => !(await plantedKept(second, aliceSlot))
  );
  const newDirectories = await loginDirectories(second, aliceSlot);
  assert.equal(newDirectories.length, 1, JSON.stringify(newDirectories));
  assert.notEqual(newDirectories[0], aliceDirectories[0]);
  // The new login's first sync has the room before a message goes into it:
  // "syncing" says the sync runs, not that its first answer is in, and a
  // busy homeserver gives it later ("no room", 2026-12-19).
  const roomsAgain = await open(second, 'rooms', {}, alice);
  await until(second, roomsAgain, 'the sealed room in the new login', (s) =>
    s.items.some((r) => r.name === 'Sealed' && r.membership === 'joined')
  );
  await send(second, sealedId, 'herons on the breakwater', alice);
  await searchUntil(second, alice, [sealedId], 'herons', 'the new login indexing', (found) =>
    found.includes('herons on the breakwater')
  );

  // What an old login left beside the running one's index is deleted when
  // the account starts again, and the running one's is kept. So are the
  // copies of sent files an earlier version left in the browser, once for
  // the account: a file still to be uploaded stays.
  await plantIndex(second, aliceSlot);
  assert.deepEqual(await mediaRecords(second), [], 'nothing kept before');
  await plantSentFile(second, pinnedFile);
  assert.equal((await mediaRecords(second)).length, 2, 'a sent file and one to upload');
  await second.reload();
  await second.waitForFunction(() => window.backendHarness !== undefined);
  reloaded = await open(second, 'accounts', {});
  await until(
    second,
    reloaded,
    'the account after a reload with a left index',
    (s) => s.status === 'ready' && s.items.length === 1 && s.items[0].phase === 'ready'
  );
  await searchUntil(second, alice, [sealedId], 'herons', 'the index kept', (found) =>
    found.includes('herons on the breakwater')
  );
  await pollUntil('the left index deleted', async () => !(await plantedKept(second, aliceSlot)));
  await pollUntil(
    'the sent file removed',
    async () => (await mediaRecords(second)).map(({ id }) => id).join() === pinnedFile.id
  );
  assert.deepEqual(await loginDirectories(second, aliceSlot), newDirectories);

  // The running login's index was being made again (the settings' reset)
  // when the app stopped: as it starts again, the deletion is finished and
  // the index made anew, instead of the index staying busy for good.
  const newMarker = `search-deleting/.dirac-search/${newDirectories[0]}`;
  await appValue(second, newMarker, '1');
  await second.reload();
  await second.waitForFunction(() => window.backendHarness !== undefined);
  reloaded = await open(second, 'accounts', {});
  await until(
    second,
    reloaded,
    'the account after a reload during a reset',
    (s) => s.status === 'ready' && s.items.length === 1 && s.items[0].phase === 'ready'
  );
  const remade = await open(second, 'searchIndex', {}, alice);
  await searchUntil(second, alice, [sealedId], 'herons', 'the index made anew', (found) =>
    found.every((body) => !String(body).startsWith('error'))
  );
  await until(second, remade, 'the index made anew', (s) => s.value && !s.value.unavailable);
  assert.equal(await appValue(second, newMarker), null, 'the reset still written down');
  assert.deepEqual(await loginDirectories(second, aliceSlot), newDirectories);

  // Just after a login the SDK still has work under way on the account,
  // which keeps its stores open for up to half a minute. Signing out and in
  // again on the slot, and removing the account, do not wait for that:
  // each deletes the stores, and both a second deletion and opening them
  // again would otherwise wait until those connections closed.
  const carolLate = await login(second, accounts[2]);
  await until(
    second,
    reloaded,
    'both accounts syncing',
    (s) => s.items.length === 2 && s.items.every((a) => a.phase === 'ready' && a.sync === 'running')
  );
  const carolLateSlot = slotOf(await until(second, reloaded, 'the slots', () => true), carolLate);
  const quick = async (what, command) => {
    const start = Date.now();
    await command();
    const took = Date.now() - start;
    assert.ok(took < 3_000, `${what} took ${took} ms`);
    return took;
  };
  await second.waitForTimeout(3_000);
  await request(second, 'auth.logout', {}, carolLate);
  await request(second, 'auth.discover', { server: upstream }, `pending:${carolLateSlot}`);
  const carolAgainMs = await quick('signing in again just after a login', () =>
    request(
      second,
      'auth.loginPassword',
      { server: upstream, user: accounts[2].user, password: accounts[2].password },
      `pending:${carolLateSlot}`
    )
  );
  await second.waitForTimeout(3_000);
  const removeMs = await quick('removing an account just after a login', () =>
    removeAsUser(second, carolLate)
  );
  await storesGone(second, carolLateSlot);

  // A removal whose stores cannot be deleted, because something else holds
  // them open and does not let go, fails instead of reporting success. The
  // account stays listed, shown unfinished, and removing it again once the
  // stores are free finishes it.
  await second.evaluate(async (prefix) => {
    const { name } = (await indexedDB.databases()).find((d) => d.name.startsWith(prefix));
    window.heldDatabase = await new Promise((resolve, reject) => {
      const opening = indexedDB.open(name);
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
  }, `dirac-${aliceSlot}:`);
  const refusedRemoval = await removeAsUser(second, alice).then(
    () => undefined,
    (error) => error.message
  );
  // Firefox does not always say that a store is held open: then the wait for it ends.
  assert.match(refusedRemoval ?? 'it reported success', /still open|did not finish in time/);
  const unfinished = await until(second, reloaded, 'the removal shown unfinished', (s) =>
    s.items.some((a) => a.attention === 'teardownUnfinished')
  );
  assert.deepEqual(
    unfinished.items.map((a) => [a.account, a.attention]),
    [[alice, 'teardownUnfinished']]
  );
  await second.evaluate(() => window.heldDatabase.close());
  const finished = await removeAsUser(second, alice);
  assert.equal(finished.sessionEnded, true);
  await until(second, reloaded, 'no account left', (s) => s.items.length === 0);
  await storesGone(second, aliceSlot);

  // Two logins at once on one slot (a double click on Login): one signs in,
  // the other is refused, and the slot holds the one session.
  const { account: racing } = await request(second, 'accounts.beginLogin', {});
  await request(second, 'auth.discover', { server: upstream }, racing);
  const twice = await Promise.allSettled(
    [0, 1].map(() =>
      request(
        second,
        'auth.loginPassword',
        { server: upstream, user: accounts[2].user, password: accounts[2].password },
        racing
      )
    )
  );
  const outcomes = twice.map((r) => (r.status === 'fulfilled' ? 'signed in' : r.reason.message));
  const won = twice.filter((r) => r.status === 'fulfilled');
  assert.equal(won.length, 1, `two logins at once: ${JSON.stringify(outcomes)}`);
  const one = await until(
    second,
    reloaded,
    'the one session',
    (s) => s.items.length === 1 && s.items[0].phase === 'ready'
  );
  assert.equal(one.items[0].account, won[0].value.account);

  // A removal while the account's worker is still starting, as a slow
  // device starts it: the hub does not take its silence for absence and
  // delete the account's data under it, but waits until it takes the wipe
  // up. Two removals at once both get the one outcome.
  const lateAccount = won[0].value.account;
  const lateSlot = one.items[0].slot;
  const workerLock = `dirac-worker:dirac-account-${lateSlot}`;
  await second.close();
  // With its last tab gone the account's worker stops, and a page that runs
  // no backend takes the lock it runs under.
  const holder = await context.newPage();
  await holder.goto(`${base}/manifest.json`);
  await holder.evaluate(
    (name) =>
      new Promise((granted, failed) => {
        setTimeout(() => failed(new Error(`${name} was not let go`)), 30_000);
        navigator.locks.request(
          name,
          () =>
            new Promise((release) => {
              window.releaseWorkerLock = release;
              granted();
            })
        );
      }),
    workerLock
  );
  const third = await openTab(context, errors);
  const thirdAccounts = await open(third, 'accounts', {});
  await until(
    third,
    thirdAccounts,
    'the account in a new tab',
    (s) => s.status === 'ready' && s.items.length === 1
  );
  // The new tab starts the account's worker, which waits for the lock.
  const lockWaitDeadline = Date.now() + 10_000;
  while (
    !(await holder.evaluate(
      async (name) => (await navigator.locks.query()).pending.some((l) => l.name === name),
      workerLock
    ))
  ) {
    if (Date.now() > lockWaitDeadline)
      throw new Error('the account worker never asked for its lock');
    await holder.waitForTimeout(100);
  }
  // Nothing is deleted before the removal is recorded. The holder keeps the
  // app's own store busy, so the hub's record of the removal waits, and
  // listens on the workers' bus. A summary of the account arrives
  // meanwhile, as one from its worker starting would: the hub does not ask
  // the account to wipe itself until the record is saved.
  const summary = (await third.evaluate((h) => window.backendHarness.read(h), thirdAccounts))
    .items[0];
  const bus = await third.evaluate(() => window.backendHarness.bus);
  await holder.evaluate(
    (name) =>
      new Promise((ready, failed) => {
        window.heard = [];
        window.bus = new BroadcastChannel(name);
        window.bus.onmessage = (event) => window.heard.push(event.data);
        const opening = indexedDB.open('dirac-app');
        opening.onerror = () => failed(opening.error);
        opening.onsuccess = () => {
          const database = opening.result;
          const transaction = database.transaction('values', 'readwrite');
          const values = transaction.objectStore('values');
          let busy = true;
          // A transaction stays open while it has requests under way.
          const spin = () => {
            if (busy) values.get('nothing').onsuccess = spin;
          };
          spin();
          transaction.oncomplete = () => database.close();
          window.freeValues = () => {
            busy = false;
          };
          ready();
        };
      }),
    bus
  );
  await third.evaluate((account) => {
    window.removals = Promise.allSettled(
      [0, 1].map(() => window.backendHarness.removeAsUser(account))
    ).then((all) =>
      all.map((r) => (r.status === 'fulfilled' ? { ok: r.value } : { error: r.reason.message }))
    );
    window.removals.then((all) => {
      window.removed = all;
    });
  }, lateAccount);
  await holder.waitForTimeout(1_000);
  await holder.evaluate((s) => window.bus.postMessage({ type: 'summary', summary: s }), summary);
  await holder.waitForTimeout(2_000);
  const wipeAsked = () =>
    holder.evaluate(
      (slot) => window.heard.some((m) => m.type === 'wipe' && m.slot === slot),
      lateSlot
    );
  assert.equal(await wipeAsked(), false, 'a wipe was asked for before the removal was recorded');
  await holder.evaluate(() => window.freeValues());
  const wipeDeadline = Date.now() + 10_000;
  while (!(await wipeAsked())) {
    if (Date.now() > wipeDeadline) {
      const removed = JSON.stringify(await third.evaluate(() => window.removed));
      const heard = await holder.evaluate(() => window.heard.map(({ type, slot }) => [type, slot]));
      throw new Error(
        `the recorded removal never asked for a wipe: ${removed}, heard ${JSON.stringify(heard)}`
      );
    }
    await holder.waitForTimeout(100);
  }
  await holder.evaluate(() => window.bus.close());
  await third.waitForTimeout(6_000);
  assert.equal(await third.evaluate(() => window.removed), undefined, 'the removal waits');
  const lateStores = await third.evaluate(
    async (prefix) => (await indexedDB.databases()).filter((d) => d.name.startsWith(prefix)).length,
    `dirac-${lateSlot}:`
  );
  assert.ok(lateStores > 0, 'the stores of a starting worker are left alone');
  await holder.evaluate(() => window.releaseWorkerLock());
  const removals = await third.evaluate(() => window.removals);
  assert.deepEqual(removals[0], removals[1], `two removals: ${JSON.stringify(removals)}`);
  assert.equal(removals[0].ok?.sessionEnded, true, JSON.stringify(removals));
  await until(third, thirdAccounts, 'no account left', (s) => s.items.length === 0);
  await storesGone(third, lateSlot);
  const fatal = await third.evaluate(() => window.backendHarness.fatal);
  assert.deepEqual(fatal, []);

  // A login left unfinished is forgotten when the app starts again, but
  // only once no worker runs it: one may still be signing a session out
  // there. The holder stands in for such a worker by holding its lock.
  const { account: leftLogin } = await request(third, 'accounts.beginLogin', {});
  await request(third, 'auth.discover', { server: upstream }, leftLogin);
  const unfinishedSlot = leftLogin.slice('pending:'.length);
  await third.close();
  const holdLock = (name) =>
    holder.evaluate(
      (n) =>
        new Promise((granted, failed) => {
          setTimeout(() => failed(new Error(`${n} was not let go`)), 30_000);
          navigator.locks.request(
            n,
            () =>
              new Promise((release) => {
                window.releaseLocks = [...(window.releaseLocks ?? []), release];
                granted();
              })
          );
        }),
      name
    );
  const releaseLocks = () =>
    holder.evaluate(() => {
      (window.releaseLocks ?? []).forEach((release) => release());
      window.releaseLocks = [];
    });
  // Both workers stopped with the last tab.
  await holdLock(`dirac-worker:dirac-account-${unfinishedSlot}`);
  await holdLock('dirac-worker:dirac-hub');
  await holder.evaluate(() => {
    const [hub] = window.releaseLocks.splice(1, 1);
    hub();
  });
  const registered = async (page) => {
    const value = await appValue(page, 'registry');
    const registry = typeof value === 'string' ? JSON.parse(value) : value;
    return registry.accounts.some((entry) => entry.slot === unfinishedSlot);
  };
  const fourth = await openTab(context, errors);
  await until(
    fourth,
    await open(fourth, 'accounts', {}),
    'the hub started',
    (s) => s.status === 'ready'
  );
  assert.equal(await registered(fourth), true, 'a login still run elsewhere was forgotten');
  await fourth.close();
  await releaseLocks();
  await holdLock('dirac-worker:dirac-hub');
  await releaseLocks();
  // Interrupt pruning at account-store deletion. The recovery record
  // must already exist while both the store and registry entry survive.
  await plantIndex(holder, unfinishedSlot);
  const abandonedMarker = `search-abandoned-slot/${unfinishedSlot}`;
  const abandonedIndex = `search-deleting/.dirac-search/${plantedDirectory(unfinishedSlot)}`;
  await holdLock(`dirac-search-index:.dirac-search/${plantedDirectory(unfinishedSlot)}`);
  await holder.evaluate(
    (slot) =>
      new Promise((resolve, reject) => {
        const opening = indexedDB.open(`dirac-${slot}:prune-fixture`);
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          window.pruneStore = opening.result;
          window.pruneStore.onversionchange = () => {
            window.pruneStarted = true;
          };
          resolve();
        };
      }),
    unfinishedSlot
  );
  const blocked = await openTab(context, errors);
  const pruningAccounts = await open(blocked, 'accounts', {});
  await pollUntil('pruning asked to delete the held store', () =>
    holder.evaluate(() => window.pruneStarted === true)
  );
  assert.equal(
    await appValue(holder, abandonedMarker),
    '1',
    'cleanup was not recorded before pruning'
  );
  assert.equal(
    await registered(holder),
    true,
    'the registry changed before the slot stores were deleted'
  );
  await holder.evaluate(() => window.pruneStore.close());
  await until(blocked, pruningAccounts, 'the hub started', (s) => s.status === 'ready');
  // The unfinished login is a recorded removal that the started hub
  // finishes; the held search index must not hold it up.
  await pollUntil(
    'search cleanup held up account startup',
    async () => (await registered(blocked)) === false
  );
  assert.equal(await plantedKept(blocked, unfinishedSlot), true);
  await pollUntil(
    'the held index still has its deletion record',
    async () => (await appValue(blocked, abandonedIndex)) === '1'
  );
  await blocked.close();
  await releaseLocks();
  await holdLock('dirac-worker:dirac-hub');
  // A past crash could also leave a session and index without a registry
  // entry or a cleanup record. Neither grants the orphan ownership.
  const unrecordedSlot = `${unfinishedSlot}-orphan`;
  await plantIndex(holder, unrecordedSlot);
  const orphanLocation = { stores: 'left-by-the-suite' };
  await appValue(holder, `session/${unrecordedSlot}`, JSON.stringify(orphanLocation));
  const orphanMarker = `search-deleting/.dirac-search/${plantedDirectory(unrecordedSlot)}`;
  assert.equal(await appValue(holder, orphanMarker), null);
  await releaseLocks();
  const fifth = await openTab(context, errors);
  await until(
    fifth,
    await open(fifth, 'accounts', {}),
    'the hub started',
    (s) => s.status === 'ready'
  );
  const forgetDeadline = Date.now() + 10_000;
  while (await registered(fifth)) {
    if (Date.now() > forgetDeadline) throw new Error('an unfinished login was never forgotten');
    await fifth.waitForTimeout(100);
  }
  await storesGone(fifth, unfinishedSlot);
  await indexGone(fifth, unfinishedSlot);
  await indexGone(fifth, unrecordedSlot);
  assert.equal(await appValue(fifth, abandonedIndex), null);
  assert.equal(await appValue(fifth, orphanMarker), null);
  await holder.close();
  await fifth.close();

  assert.deepEqual(errors, []);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      browser: browserName,
      sharedWorkers,
      helloMs,
      searchMs,
      twoTabs: true,
      reload: true,
      remove: true,
      hungRemoveMs,
      indexRemovalMs,
      loginAgainMs,
      carolAgainMs,
      removeMs,
      unfinishedRemoval: true,
      twoLoginsAtOnce: outcomes,
      removalWhileStarting: true,
      removalRecordedFirst: true,
      twoRemovalsAtOnce: true,
      unfinishedLoginKeptWhileRun: true,
      leftIndexCleared: true,
      hubDeletesIndex: true,
      localMedia: true,
      uploadProgress: progress,
      cancelAborts: true,
      progressSteps: true,
      keyExportsKeepTheWorkerFree: true,
    })
  );
  await context.close();
} finally {
  await browser.close();
  uploads.close();
  stalls.close();
}
