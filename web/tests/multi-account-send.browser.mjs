// Three accounts share an HTTP/1.1 homeserver. Their long polls must leave
// connections free for read receipts and sending a message.
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, say } from './support/homeserver.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 4) {
  console.log('skipped: a homeserver and four test accounts are needed');
  process.exit(0);
}

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const patience = { timeout: 60_000 };
const prompt = { timeout: 5_000 };
const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'chromium');
const users = new Map();
const seen = new Map();
const polls = new Map();
const held = new Map();
const receipts = new Set();
const open = new Set();
let gated = false;
let peak = 0;
// A poll that makes way for another is given up first. Firefox closes its
// connection a moment later, which is no connection kept.
const LASTS = 500;
const counting = setInterval(() => {
  const lasting = Array.from(polls.values()).filter(({ since }) => Date.now() - since >= LASTS);
  peak = Math.max(peak, lasting.length);
}, 50);

const proxy = http.createServer((incoming, outgoing) => {
  const url = new URL(incoming.url, homeserver);
  if (url.pathname.startsWith('/.well-known/')) {
    outgoing.writeHead(404).end();
    return;
  }
  const login = incoming.method === 'POST' && url.pathname.endsWith('/login');
  const longPoll =
    incoming.method === 'POST' &&
    url.pathname.endsWith('/sync') &&
    Number(url.searchParams.get('timeout')) > 0;
  const receipt =
    incoming.method === 'POST' &&
    decodeURIComponent(url.pathname).match(
      /\/rooms\/([^/]+)\/(read_markers|receipt\/[^/]+\/(.+))$/
    );
  const payload = [];
  if (receipt || longPoll) incoming.on('data', (chunk) => payload.push(chunk));
  if (longPoll) {
    incoming.on('end', () => {
      const user = users.get(incoming.headers.authorization);
      const { conn_id: connection } = JSON.parse(Buffer.concat(payload).toString());
      if (user && connection) {
        if (!seen.has(user)) seen.set(user, new Set());
        seen.get(user).add(connection);
      }
      if (!outgoing.destroyed) {
        polls.set(outgoing, { user, connection, since: Date.now() });
      }
    });
  }
  const upstream = url.protocol === 'https:' ? https : http;
  const request = upstream.request(
    url,
    {
      method: incoming.method,
      headers: { ...incoming.headers, host: url.host, 'accept-encoding': 'identity' },
    },
    (response) => {
      const forward = () => {
        if (!outgoing.destroyed) {
          outgoing.writeHead(response.statusCode, response.headers);
          response.pipe(outgoing);
        }
      };
      if (login && response.statusCode === 200) {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const content = Buffer.concat(chunks);
          const { access_token: token, user_id: user } = JSON.parse(content.toString());
          users.set(`Bearer ${token}`, user);
          if (!outgoing.destroyed)
            outgoing.writeHead(response.statusCode, response.headers).end(content);
        });
        return;
      }
      if (receipt && response.statusCode === 200) {
        const body = JSON.parse(Buffer.concat(payload).toString() || '{}');
        const event = receipt[3] ?? body['m.read'] ?? body['m.read.private'];
        if (event) receipts.add(`${receipt[1]}/${event}`);
      }
      const poll = polls.get(outgoing);
      if (gated && longPoll && !open.has(poll?.user)) {
        held.set(outgoing, forward);
      } else {
        forward();
      }
    }
  );
  request.on('error', () => outgoing.destroy());
  outgoing.on('close', () => {
    polls.delete(outgoing);
    held.delete(outgoing);
    if (!outgoing.writableFinished) request.destroy();
  });
  incoming.pipe(request);
});

const letSync = (user) => {
  open.add(user);
  for (const [response, forward] of held) {
    if (polls.get(response)?.user !== user) continue;
    held.delete(response);
    forward();
  }
};

const pollsOf = (user) =>
  new Set(
    Array.from(polls.values())
      .filter((poll) => poll.user === user)
      .map((poll) => poll.connection)
  );

try {
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', () => resolve(undefined)));
  const signedIn = await Promise.all(
    accounts.slice(0, 3).map((account) => device(homeserver, account))
  );
  const [creator, ...others] = signedIn;
  const observer = await device(homeserver, accounts[3]);
  const name = 'Shared Hall';
  const room = await creator.createRoom({ name, preset: 'public_chat' });
  const createdAt = Date.now();
  await observer.join(room);
  const encrypted = await creator.createRoom({
    name: 'Private Gallery',
    preset: 'private_chat',
    invite: others.map(({ userId }) => userId),
    initial_state: [
      {
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      },
    ],
  });
  for (const other of others) {
    await other.join(room);
    await other.join(encrypted);
  }

  const context = await browser.newContext();
  const { port } = /** @type {import('node:net').AddressInfo} */ (proxy.address());
  const config = {
    defaultHomeserver: 0,
    homeserverList: [`http://127.0.0.1:${port}`],
    allowCustomHomeservers: false,
    hashRouter: { enabled: true, basename: '/' },
  };
  await context.route('**/config.json', (route) => route.fulfill({ json: config }));
  const username = 'input[name="usernameInput"]';
  const tabs = [];
  // Keep the other two login pages open before the first account signs in.
  for (const _ of signedIn) {
    const tab = await context.newPage();
    await tab.goto(`${base}/`);
    await tab.locator(username).waitFor(patience);
    tabs.push(tab);
  }
  for (const [index, tab] of tabs.entries()) {
    await tab.locator(username).fill(accounts[index].user);
    await tab.locator('input[name="passwordInput"]').fill(accounts[index].password);
    await tab.getByRole('button', { name: 'Sign In', exact: true }).click();
    await tab.waitForURL(/#\/home\//, patience);
    if (index !== 0) await tab.close();
  }
  const [page] = tabs;
  await page.bringToFront();
  // A browser gives the tab that shows next the focus as another is closed, by
  // which the app knows its account to be the one in front. Playwright's Firefox does not.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const row = page.locator(`[data-room-id="${room}"]`);
  await row.waitFor(patience);
  await eventually(() => signedIn.every(({ userId }) => seen.get(userId)?.size === 2), patience);
  // While the accounts catch up, their polls are answered at once.
  await eventually(() => peak >= 4, patience);
  assert.equal(peak, 4, 'three accounts must share only four long-poll connections');

  // The SDK allows recently created rooms time for their initial state.
  await page.waitForTimeout(Math.max(0, 16_000 - (Date.now() - createdAt)));
  gated = true;
  await eventually(() => polls.size === 4 && pollsOf(creator.userId).size === 2, patience);
  letSync(creator.userId);
  const incomingText = 'Welcome to the hall';
  const incomingEvent = await observer.send(room, incomingText);
  await eventually(async () => (await row.getAttribute('data-highlight')) === 'true', prompt);
  open.delete(creator.userId);

  await row.getByText(name, { exact: true }).click(patience);
  await page.getByTestId('timeline').getByText(incomingText, { exact: true }).waitFor(prompt);
  await eventually(() => receipts.has(`${room}/${incomingEvent}`), prompt);
  const text = 'A message while sync is waiting';
  await say(page, text);
  const event = await eventually(
    async () => (await observer.latest(room)).find((candidate) => candidate.content?.body === text),
    prompt
  );
  assert.equal(event.type, 'm.room.message');

  // Pick a background account without both polls. No background response is
  // released until both of its polls have reached the server after the switch.
  const next = others.find(({ userId }) => pollsOf(userId).size < 2);
  assert.ok(next, 'one background account is waiting for a sync slot');
  await page.evaluate(async (account) => {
    const { startBackend } = await import('/src/app/state/backend.ts');
    const backend = await startBackend();
    await backend.client.request('accounts.setActive', { account });
  }, next.userId);
  await page.reload();
  await page.goto(`${base}/#/home/${encodeURIComponent(encrypted)}`);
  // The app starts first, which takes seconds on a slow machine.
  await eventually(() => pollsOf(next.userId).size === 2, patience);
  letSync(next.userId);
  const privateText = 'A new encrypted message after switching accounts';
  await page.evaluate(
    async ({ account, roomId, body }) => {
      const { startBackend } = await import('/src/app/state/backend.ts');
      const backend = await startBackend();
      const signIn = backend.accounts.get(account)?.signIn;
      await backend.client.request(
        'timeline.send',
        { roomId, focus: { t: 'live' }, showHidden: false, content: { msgtype: 'm.text', body } },
        account,
        { signIn }
      );
    },
    { account: creator.userId, roomId: encrypted, body: privateText }
  );
  await page.getByTestId('timeline').getByText(privateText, { exact: true }).waitFor(patience);
  assert.equal(
    (await next.latest(encrypted)).find(({ type }) => type === 'm.room.encrypted')?.type,
    'm.room.encrypted'
  );
  assert.equal(peak, 4, 'a switch must preserve the long-poll limit');
  console.log('ok: six sync streams shared four connections, with timely sends and receipts');
  console.log('ok: the newly focused account received both the message and its key');
} finally {
  clearInterval(counting);
  gated = false;
  held.forEach((forward) => forward());
  await browser.close();
  proxy.closeAllConnections();
  proxy.close();
}
