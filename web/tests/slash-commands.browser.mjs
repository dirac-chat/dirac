// Every slash command in the whole client on a played backend: typed and
// completed as the user does it, judged by what reaches the backend and what
// the page says. See the README.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base = process.env.WHOLE_APP_TEST_URL ?? 'http://127.0.0.1:8099';
const browser = await openHarnessBrowser(process.env.WHOLE_APP_TEST_BROWSER ?? 'msedge');
const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
page.setDefaultTimeout(20_000);
// Every check starts with an empty message box, whatever the last one left there.
await page.addInitScript(() => {
  if (window.location.origin === 'null') return;
  Object.keys(window.localStorage)
    .filter((key) => key.startsWith('dirac.draft.text:'))
    .forEach((key) => window.localStorage.removeItem(key));
});
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));

const HERE = '!here:example.org';
const ME = '@me:example.org';
const ALICE = '@alice:example.org';
const BOB = '@bob:example.org';
const CAROL = '@carol:other.example';

const composer = page.getByRole('textbox').last();
const menu = page.getByRole('button', { name: /^\/\w+ / });
const calls = (method, from = 0) =>
  page.evaluate(
    ([wanted, start]) =>
      window.mockBackend
        .calls()
        .slice(start)
        .filter((call) => call.method === wanted)
        .map((call) => call.params),
    [method, from]
  );
const ran = () => page.evaluate(() => window.mockBackend.calls().length);
const app = (what, ...args) =>
  page.evaluate(([name, given]) => window.wholeApp[name](...given), [what, args]);

/** Asks until `check` is content, and gives what it asked for. */
const until = async (ask, check, what) => {
  const deadline = Date.now() + 15_000;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const got = await ask();
    if (check(got)) return got;
    if (Date.now() > deadline) assert.fail(`${what}: ${JSON.stringify(got)}`);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForTimeout(25);
  }
};

const open = async () => {
  await page.goto('about:blank');
  await page.goto(`${base}/tests/whole-app.html`);
  await composer.waitFor();
};

/** What stands in the message box. */
const written = () =>
  composer.evaluate((box) => {
    const copy = box.cloneNode(true);
    copy.querySelectorAll('[data-slate-placeholder]').forEach((one) => one.remove());
    return copy.textContent.replaceAll('\uFEFF', '').trim();
  });
const holds = (text) => until(written, (got) => got === text, `the box holds "${text}"`);

/** Types a command into the emptied box, completes it with Tab and adds what follows. */
const type = async (name, rest = '') => {
  await composer.click();
  if ((await written()) !== '') {
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Delete');
    await holds('');
  }
  await page.keyboard.type(`/${name}`);
  await page.getByRole('button', { name: new RegExp(`^/${name} `) }).waitFor();
  await page.keyboard.press('Tab');
  await menu.first().waitFor({ state: 'detached' });
  if (rest) await page.keyboard.type(rest);
};
/**
 * Sends what is typed: the box is empty or gone then, or a notice says at once why
 * the command failed, and what was typed is back.
 */
const send = async () => {
  const from = await ran();
  await page.evaluate(() => {
    const box = Array.from(document.querySelectorAll('[role="textbox"]')).at(-1);
    const seen = document.documentElement.dataset;
    const notices = () => document.querySelectorAll('[aria-label="Dismiss"]').length;
    const before = notices();
    seen.sent = 'no';
    new MutationObserver((_, observer) => {
      // A command that opens another room takes the box with it.
      const isEmpty = !box.isConnected || box.querySelector('[data-slate-placeholder]');
      if (!isEmpty && notices() <= before) return;
      seen.sent = 'yes';
      observer.disconnect();
    }).observe(document.body, { childList: true, subtree: true });
  });
  await page.keyboard.press('Enter');
  await until(
    () => page.evaluate(() => document.documentElement.dataset.sent),
    (is) => is === 'yes',
    'the box is empty or a notice there'
  );
  return from;
};
const run = async (name, rest) => {
  await type(name, rest);
  return send();
};
/** The calls of a method a command made, once there are as many as expected. */
const made = async (from, method, count = 1) => {
  const got = await until(
    () => calls(method, from),
    (list) => list.length >= count,
    `${count} ${method}`
  );
  assert.equal(got.length, count, `${method}: ${JSON.stringify(got)}`);
  return got;
};
const notSent = async (from) => assert.deepEqual(await calls('timeline.send', from), []);
const said = (text) => page.getByText(text).first().waitFor();

const failed = [];
let checks = 0;
const check = async (name, body) => {
  checks += 1;
  try {
    await open();
    await body();
  } catch (error) {
    failed.push(name);
    console.log(`FAIL ${name}\n  ${error.message.split('\n').slice(0, 12).join('\n  ')}`);
  }
};

await check('the menu lists the commands, narrows while typing and completes', async () => {
  await composer.click();
  await page.keyboard.type('/');
  await page.getByText('Commands', { exact: true }).waitFor();
  const names = await menu.evaluateAll((items) =>
    items.map((item) => item.innerText.trim().split(/\s/)[0])
  );
  assert.deepEqual([...names].sort(), [
    '/acl',
    '/ban',
    '/converttodm',
    '/converttoroom',
    '/delete',
    '/disinvite',
    '/ignore',
    '/invite',
    '/join',
    '/kick',
    '/leave',
    '/me',
    '/myroomavatar',
    '/myroomnick',
    '/notice',
    '/poll',
    '/shrug',
    '/startdm',
    '/tableflip',
    '/unban',
    '/unflip',
    '/unignore',
  ]);
  await page.keyboard.type('shr');
  await until(
    () => menu.count(),
    (count) => count === 1,
    'one command left'
  );
  await menu.first().click();
  const from = await send();
  const [{ content }] = await made(from, 'timeline.send');
  assert.equal(content.body.trim(), '¯\\_(ツ)_/¯');
});

await check('text that only looks like a command is sent as text', async () => {
  await composer.click();
  await page.keyboard.type('/nosuchcommand here');
  const from = await send();
  const [{ content }] = await made(from, 'timeline.send');
  assert.equal(content.body, '/nosuchcommand here');
});

await check('/me, /notice and the faces send a message', async () => {
  const sent = async (name, rest) => {
    const from = await run(name, rest);
    const [{ content, roomId }] = await made(from, 'timeline.send');
    assert.equal(roomId, HERE);
    return [content.msgtype, content.body.trim()];
  };
  assert.deepEqual(await sent('me', 'waves'), ['m.emote', 'waves']);
  assert.deepEqual(await sent('notice', 'heads up'), ['m.notice', 'heads up']);
  assert.deepEqual(await sent('shrug', 'who knows'), ['m.text', '¯\\_(ツ)_/¯ who knows']);
  assert.deepEqual(await sent('tableflip'), ['m.text', '(╯°□°)╯︵ ┻━┻']);
  assert.deepEqual(await sent('unflip'), ['m.text', '┬─┬ノ( º_ºノ)']);
});

await check('/invite and /disinvite take users and a reason', async () => {
  let from = await run('invite', `${ALICE} ${CAROL} -r for the plan`);
  const invited = await made(from, 'room.invite', 2);
  assert.deepEqual(
    invited.map(({ roomId, userId, reason }) => [roomId, userId, reason]),
    [
      [HERE, ALICE, 'for the plan'],
      [HERE, CAROL, 'for the plan'],
    ]
  );
  await notSent(from);
  await app('answerRequest', `/state/m.room.member/${encodeURIComponent(BOB)}`, {
    result: { membership: 'invite' },
  });
  from = await run('disinvite', `${BOB} -r plans changed`);
  const [kicked] = await made(from, 'room.kick');
  assert.deepEqual([kicked.roomId, kicked.userId, kicked.reason], [HERE, BOB, 'plans changed']);
});

await check('/disinvite removes nobody who has joined, and names whom it left alone', async () => {
  const is = (userId, answer) =>
    app('answerRequest', `/state/m.room.member/${encodeURIComponent(userId)}`, answer);
  await is(ALICE, { result: { membership: 'join' } });
  await is(BOB, { result: { membership: 'invite' } });
  await is(CAROL, { result: { membership: 'ban' } });
  const from = await run('disinvite', `${ALICE} ${BOB} ${CAROL}`);
  await said(
    `${ALICE} has already joined this room. ${CAROL} has no pending invitation to this room.`
  );
  const kicked = await made(from, 'room.kick');
  assert.deepEqual(
    kicked.map(({ userId }) => userId),
    [BOB]
  );
});

await check('/kick and /ban take users and whole servers, /unban users', async () => {
  const member = (membership) => ({ membership });
  await app('state', 'm.room.member', ALICE, member('join'));
  await app('state', 'm.room.member', CAROL, member('join'));
  await app('state', 'm.room.member', '@dave:other.example', member('ban'));
  await app('state', 'm.room.member', '@erin:other.example', member('leave'));
  let from = await run('kick', `${ALICE} other.example -r noise`);
  const kicked = await made(from, 'room.kick', 2);
  assert.deepEqual(
    kicked.map(({ userId, reason }) => [userId, reason]),
    [
      [ALICE, 'noise'],
      [CAROL, 'noise'],
    ]
  );
  from = await run('ban', BOB);
  const [banned] = await made(from, 'room.ban');
  assert.deepEqual([banned.roomId, banned.userId], [HERE, BOB]);
  from = await run('unban', `${BOB} ${CAROL}`);
  const unbanned = await made(from, 'room.unban', 2);
  assert.deepEqual(
    unbanned.map(({ userId }) => userId),
    [BOB, CAROL]
  );
});

await check(
  '/kick and /ban take servers that are addresses, whole and with their port',
  async () => {
    const members = [
      '@erin:192.0.2.7',
      '@odd one:192.0.2.7',
      '@frank:192.0.2.7:8448',
      '@grace:192.0.2.70',
      '@heidi:[2001:db8::7]',
      '@ivan:[2001:db8::7]:8448',
      '@judy:localhost',
      '@bob:example.org',
    ];
    await Promise.all(
      members.map((id) => app('state', 'm.room.member', id, { membership: 'join' }))
    );
    const users = (list) => list.map(({ userId }) => userId).sort();
    let from = await run('kick', '192.0.2.7 -r noise');
    assert.deepEqual(users(await made(from, 'room.kick', 2)), [members[0], members[1]]);
    from = await run('ban', '192.0.2.7:8448 [2001:db8::7] localhost');
    assert.deepEqual(
      users(await made(from, 'room.ban', 3)),
      [members[2], members[4], members[6]].sort()
    );
    // The end of an address or its port alone is nobody's server.
    from = await run('ban', `8448 0.2.7 ${BOB}`);
    assert.deepEqual(users(await made(from, 'room.ban')), [BOB]);
  }
);

await check('/kick and /ban leave the user out of their own server, unless named', async () => {
  // eslint-disable-next-line no-await-in-loop
  for (const userId of [ME, ALICE, BOB])
    await app('state', 'm.room.member', userId, { membership: 'join' });
  for (const [name, method] of [
    ['kick', 'room.kick'],
    ['ban', 'room.ban'],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    let from = await run(name, 'example.org');
    assert.deepEqual(
      // eslint-disable-next-line no-await-in-loop
      (await made(from, method, 2)).map(({ userId }) => userId),
      [ALICE, BOB]
    );
    // eslint-disable-next-line no-await-in-loop
    from = await run(name, ME);
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await made(from, method))[0].userId, ME);
  }
});

await check('a reason may hold words that start with a hyphen', async () => {
  const from = await run('ban', `${BOB} -r he said -no and left -t once`);
  const [banned] = await made(from, 'room.ban');
  assert.deepEqual([banned.userId, banned.reason], [BOB, 'he said -no and left -t once']);
});

await check('/ignore and /unignore', async () => {
  let from = await run('ignore', `${ALICE} ${BOB}`);
  assert.deepEqual((await made(from, 'user.ignore'))[0].userIds, [ALICE, BOB]);
  from = await run('unignore', ALICE);
  assert.deepEqual((await made(from, 'user.unignore'))[0].userIds, [ALICE]);
});

await check('/join takes IDs and addresses, /leave this room or others', async () => {
  let from = await run('join', '#lighthouse:example.org !far:example.org nonsense');
  const joined = await made(from, 'room.join', 2);
  assert.deepEqual(
    joined.map(({ idOrAlias }) => idOrAlias),
    ['#lighthouse:example.org', '!far:example.org']
  );
  from = await run('leave', '!far:example.org');
  assert.deepEqual((await made(from, 'room.leave'))[0].roomId, '!far:example.org');
  from = await run('leave');
  assert.deepEqual((await made(from, 'room.leave'))[0].roomId, HERE);
});

await check('/startdm makes an encrypted direct chat', async () => {
  const from = await run('startdm', ALICE);
  const [{ request }] = await made(from, 'room.create');
  assert.equal(request.is_direct, true);
  assert.deepEqual(request.invite, [ALICE]);
  assert.equal(request.initial_state[0].type, 'm.room.encryption');
});

await check('/startdm goes to the direct chat there is, unless more are named', async () => {
  const chat = '!alice:example.org';
  await app('joined', chat, 'Alice');
  await app('accountData', 'm.direct', { [ALICE]: ['!left:example.org', chat] });
  let from = await run('startdm', ALICE);
  await until(
    () => page.evaluate(() => decodeURIComponent(window.location.href)),
    (address) => address.includes(chat),
    'the chat is open'
  );
  assert.deepEqual(await calls('room.create', from), []);
  assert.deepEqual(
    await page.evaluate(() =>
      Object.entries(window.localStorage).filter(
        ([key, value]) => key.startsWith('dirac.draft.text:') && value.includes('startdm')
      )
    ),
    [],
    'the command is not left in the room it was typed in'
  );
  await open();
  await app('joined', chat, 'Alice');
  await app('accountData', 'm.direct', { [ALICE]: [chat] });
  from = await run('startdm', `${ALICE} ${BOB}`);
  assert.deepEqual((await made(from, 'room.create'))[0].request.invite, [ALICE, BOB]);
});

await check('/startdm with oneself does nothing', async () => {
  const from = await run('startdm', ME);
  await page.waitForTimeout(200);
  assert.deepEqual(await calls('room.create', from), []);
});

await check('/myroomnick and /myroomavatar change only that', async () => {
  const mine = { membership: 'join', displayname: 'Me', avatar_url: 'mxc://example.org/old' };
  await app('state', 'm.room.member', ME, mine);
  let from = await run('myroomnick', 'Harbor Master');
  let [change] = await made(from, 'room.setState');
  assert.deepEqual([change.type, change.stateKey], ['m.room.member', ME]);
  assert.deepEqual(change.content, { ...mine, displayname: 'Harbor Master' });
  from = await run('myroomavatar', 'mxc://example.org/new');
  [change] = await made(from, 'room.setState');
  assert.deepEqual(change.content, { ...mine, avatar_url: 'mxc://example.org/new' });
  await said('Updated your avatar in this room.');
  from = await run('myroomavatar', 'https://example.org/a.png');
  await said(/^Usage: \/myroomavatar/);
  assert.deepEqual(await calls('room.setState', from), []);
});

const ACL = 'm.room.server_acl';
await check('/myroomavatar alone goes back to the picture of the account', async () => {
  const mine = { membership: 'join', displayname: 'Me', avatar_url: 'mxc://example.org/old' };
  await app('answerRequest', `/profile/${encodeURIComponent(ME)}`, {
    result: { avatar_url: 'mxc://example.org/account' },
  });
  for (const rest of ['', 'reset', 'remove']) {
    await app('state', 'm.room.member', ME, mine);
    const from = await run('myroomavatar', rest);
    const [{ content }] = await made(from, 'room.setState');
    assert.deepEqual(content, { ...mine, avatar_url: 'mxc://example.org/account' });
    await said('Reverted your avatar in this room to your account avatar.');
  }
  await app('answer', 'room.setState', { error: { code: 'forbidden', message: 'Not here' } });
  await run('myroomavatar', '');
  await said(/^Couldn't update your room avatar: .*Not here/);
});

await check('/myroomavatar keeps the picture when that of the account cannot be read', async () => {
  const mine = { membership: 'join', displayname: 'Me', avatar_url: 'mxc://example.org/old' };
  await app('state', 'm.room.member', ME, mine);
  const profile = `/profile/${encodeURIComponent(ME)}`;
  await app('answerRequest', profile, { error: { code: 'network', message: 'No connection' } });
  let from = await run('myroomavatar', '');
  await said("Couldn't update your room avatar: No connection");
  assert.deepEqual(await calls('room.setState', from), []);
  // One that has none takes it away.
  await app('answerRequest', profile, { result: {} });
  from = await run('myroomavatar', '');
  assert.deepEqual((await made(from, 'room.setState'))[0].content, {
    membership: 'join',
    displayname: 'Me',
  });
});

await check('a command that needs the own membership says when it is not there', async () => {
  for (const [name, rest] of [
    ['myroomnick', 'Harbor Master'],
    ['myroomavatar', ''],
  ]) {
    await open();
    const from = await run(name, rest);
    await said('Could not read your membership in this room.');
    assert.deepEqual(await calls('room.setState', from), []);
  }
  await run('myroomnick', ' ');
  await said('/myroomnick failed: enter a display name');
});

await check('/converttodm and /converttoroom change only the list of direct chats', async () => {
  const other = { [BOB]: ['!bob:example.org'] };
  await app('answerRequest', '/members', {
    result: {
      chunk: [
        { state_key: ME, origin_server_ts: 1, content: { membership: 'join' } },
        { state_key: CAROL, origin_server_ts: 2, content: { membership: 'leave' } },
        { state_key: BOB, origin_server_ts: 4, content: { membership: 'join' } },
        { state_key: ALICE, origin_server_ts: 3, content: { membership: 'join' } },
      ],
    },
  });
  await app('answerRequest', '/account_data/m.direct', { result: other });
  let from = await run('converttodm');
  let [written] = await made(from, 'account.setData');
  assert.equal(written.type, 'm.direct');
  // With who is in the room longest, beside oneself.
  assert.deepEqual(written.content, { ...other, [ALICE]: [HERE] });
  await app('answerRequest', '/account_data/m.direct', { result: written.content });
  from = await run('converttoroom');
  [written] = await made(from, 'account.setData');
  assert.deepEqual(written.content, other);
});

await check('/converttodm changes nothing when the members cannot be read', async () => {
  await app('answerRequest', '/members', { error: { code: 'unknown', message: 'No' } });
  const from = await run('converttodm');
  await said("/converttodm failed: the room's members could not be read, so nothing was changed");
  assert.deepEqual(await calls('account.setData', from), []);
});

await check('/acl on a room without rules keeps every other server in', async () => {
  const from = await run('acl', '-d spam.example');
  const [change] = await made(from, 'room.setState');
  assert.equal(change.type, ACL);
  assert.deepEqual(change.content.allow, ['*']);
  assert.deepEqual(change.content.deny, ['spam.example']);
});

await check('/acl adds to the rules there are and takes away from them', async () => {
  await app('state', ACL, '', {
    allow: ['*'],
    allow_ip_literals: false,
    deny: ['old.example', 'spam.example'],
  });
  const from = await run('acl', '-a good.example  -d bad.example   worse.example -rd old.example');
  const [change] = await made(from, 'room.setState');
  assert.deepEqual(change.content, {
    allow: ['*', 'good.example'],
    allow_ip_literals: false,
    deny: ['spam.example', 'bad.example', 'worse.example'],
  });
});

await check('/acl writes nothing where nothing was asked, or it would shut the room', async () => {
  for (const [rest, why] of [
    ['', /name a server/],
    ['-d *', /your own server, example\.org/],
    ['-ra *', /no server would be allowed/],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const from = await run('acl', rest);
    // eslint-disable-next-line no-await-in-loop
    await said(why);
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await calls('room.setState', from), [], `/acl ${rest}`);
  }
});

await check('/delete deletes what the users wrote since then', async () => {
  const event = (id, sender, type = 'm.room.message', unsigned = {}) => ({
    event_id: id,
    sender,
    type,
    unsigned,
  });
  await app('answerRequest', '/timestamp_to_event', { result: { event_id: '$start' } });
  await app('answerRequest', '/context/', { result: { start: 'from-here' } });
  await app('answerRequest', '/messages', {
    result: {
      chunk: [
        event('$one', ALICE),
        event('$two', BOB),
        event('$gone', ALICE, 'm.room.message', { redacted_because: {} }),
        event('$sticker', ALICE, 'm.sticker'),
      ],
    },
  });
  const from = await run('delete', `${ALICE} -past 2h -t m.room.message -r spam`);
  const requests = await until(
    () => calls('raw.request', from),
    (list) => list.some(({ path }) => path.includes('/redact/')),
    'a deletion'
  );
  await page.waitForTimeout(200);
  const deletions = (await calls('raw.request', from)).filter(({ path }) =>
    path.includes('/redact/')
  );
  assert.equal(deletions.length, 1);
  assert.match(decodeURIComponent(deletions[0].path), /\/redact\/\$one\//);
  assert.deepEqual(deletions[0].body, { reason: 'spam' });
  const asked = requests.find(({ path }) => path.includes('/timestamp_to_event'));
  const since = Number(asked.query.find(([key]) => key === 'ts')[1]);
  assert.ok(Math.abs(Date.now() - 2 * 3_600_000 - since) < 60_000, `since ${since}`);
});

await check('/delete says how many messages stay, and why', async () => {
  await app('answerRequest', '/timestamp_to_event', { result: { event_id: '$start' } });
  await app('answerRequest', '/context/', { result: { start: 'from-here' } });
  await app('answerRequest', '/messages', {
    result: {
      chunk: [
        { event_id: '$name', sender: ALICE, type: 'm.room.name', state_key: '' },
        ...['$one', '$two'].map((id) => ({
          event_id: id,
          sender: ALICE,
          type: 'm.room.message',
        })),
      ],
    },
  });
  await app('answerRequest', 'two/', { error: { code: 'forbidden', message: 'Too old' } });
  await app('answerRequest', '/redact/%24one/', { result: {} });
  await run('delete', `${ALICE} -past 2h`);
  await said('1 of 2 messages could not be deleted: Too old');
});

await check('a command names what it cannot take, and does the rest', async () => {
  for (const [name, rest, method, users, why] of [
    ['invite', `bob ${ALICE}`, 'room.invite', [ALICE], 'not a user ID: bob'],
    ['invite', 'bob', 'room.invite', [], 'not a user ID: bob'],
    ['invite', '', 'room.invite', [], 'it needs a user ID'],
    ['disinvite', 'bob', 'room.kick', [], 'not a user ID: bob'],
    ['kick', `${ALICE} bob`, 'room.kick', [ALICE], 'not a user ID or a server name: bob'],
    ['ban', 'far.example', 'room.ban', [], 'nobody else here is from far.example'],
    ['unban', 'bob', 'room.unban', [], 'not a user ID: bob'],
    ['ignore', 'bob', 'user.ignore', [], 'not a user ID: bob'],
    ['unignore', '', 'user.unignore', [], 'it needs a user ID'],
    ['startdm', ME, 'room.create', [], `not another user's ID: ${ME}`],
    ['join', 'harbor', 'room.join', [], 'not a room address: harbor'],
    ['leave', 'harbor', 'room.leave', [], 'not a room ID: harbor'],
    [
      'delete',
      ALICE,
      'raw.request',
      [],
      'specify how far back to delete messages, for example -past 2h',
    ],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await open();
    // eslint-disable-next-line no-await-in-loop
    const from = await run(name, rest);
    // eslint-disable-next-line no-await-in-loop
    await page.getByText(`/${name} failed: ${why}`, { exact: true }).waitFor();
    assert.deepEqual(
      // eslint-disable-next-line no-await-in-loop
      (await calls(method, from)).map(({ userId }) => userId),
      users,
      `/${name} ${rest}`
    );
  }
});

await check('/poll opens the poll dialog, and is not offered without the power', async () => {
  const question = page.getByPlaceholder('Ask a question…');
  await type('poll');
  await page.keyboard.press('Enter');
  await page.getByText('Add option', { exact: true }).waitFor();
  assert.equal(await question.inputValue(), '');
  await open();
  // The words after it are the question.
  await type('poll', 'Tea or coffee?');
  await page.keyboard.press('Enter');
  await question.waitFor();
  assert.equal(await question.inputValue(), 'Tea or coffee?');
  // Text put in at once is a composition in Firefox.
  const option = page.getByPlaceholder('Option 1');
  await option.fill('Tea');
  await page.getByPlaceholder('Option 2').fill('Coffee');
  await page.waitForTimeout(300);
  assert.equal(await option.inputValue(), 'Tea');
  assert.ok(await page.getByRole('button', { name: 'Create poll', exact: true }).isEnabled());
  await open();
  await app('power', 0, { events: { 'org.matrix.msc3381.poll.start': 50 } });
  await composer.click();
  await page.keyboard.type('/');
  await until(
    () => menu.count(),
    (count) => count === 21,
    'every command but one'
  );
  assert.equal(await page.getByRole('button', { name: /^\/poll / }).count(), 0);
});

await check('/ban names those it failed for', async () => {
  await app('answer', 'room.ban', { error: { code: 'forbidden', message: 'They are an admin' } });
  await run('ban', `${ALICE} ${BOB}`);
  await said('/ban failed: They are an admin (@alice:example.org, @bob:example.org)');
});

for (const [name, one, other, method, reason] of [
  ['invite', ALICE, BOB, 'room.invite', ' -r for the plan'],
  ['unban', ALICE, BOB, 'room.unban', ''],
  ['join', '#lighthouse:example.org', '!far:example.org', 'room.join', ''],
  ['leave', '!near:example.org', '!far:example.org', 'room.leave', ''],
]) {
  // eslint-disable-next-line no-await-in-loop
  await check(`/${name} names those it failed for and brings back only them`, async () => {
    // The first is refused and the second is not.
    await app('answerOnce', method, { error: { code: 'forbidden', message: 'Not allowed' } });
    const from = await run(name, `${one} ${other}  ${other}${reason}`);
    await said(`/${name} failed: Not allowed (${one})`);
    // A name given twice counts once.
    const asked = await made(from, method, 2);
    assert.deepEqual(
      asked.map(({ userId, idOrAlias, roomId }) => userId ?? idOrAlias ?? roomId),
      [one, other]
    );
    await holds(`/${name} ${one}${reason}`);
    const again = await send();
    await made(again, method);
    await holds('');
  });
}

await check('what a command cannot take comes back without what it did', async () => {
  await run('invite', `bob ${ALICE}`);
  await said('/invite failed: not a user ID: bob');
  await holds('/invite bob');
  await app('answer', 'room.unban', { error: { code: 'forbidden', message: 'Not allowed' } });
  await run('unban', `${ALICE} ${BOB}`);
  await said(`/unban failed: Not allowed (${ALICE}, ${BOB})`);
  await holds(`/unban ${ALICE} ${BOB}`);
});

for (const [name, rest, method] of [
  ['invite', ALICE, 'room.invite'],
  ['kick', ALICE, 'room.kick'],
  ['ban', ALICE, 'room.ban'],
  ['unban', ALICE, 'room.unban'],
  ['ignore', ALICE, 'user.ignore'],
  ['join', '#lighthouse:example.org', 'room.join'],
  ['leave', '', 'room.leave'],
  ['startdm', ALICE, 'room.create'],
  ['acl', '-d spam.example', 'room.setState'],
]) {
  // eslint-disable-next-line no-await-in-loop
  await check(`/${name} says when the homeserver refuses it`, async () => {
    await app('answer', method, {
      error: { code: 'forbidden', message: 'You are not allowed to do this here' },
    });
    const from = await run(name, rest);
    await said(new RegExp(`^/${name} failed: .*not allowed to do this here`));
    await notSent(from);
    await holds(`/${name} ${rest}`.trim());
  });
}

await check('a command that failed comes back as it was typed, to be corrected', async () => {
  await run('invite', '-r for the *plan* bob');
  await said('/invite failed: it needs a user ID');
  await holds('/invite -r for the *plan* bob');
  await run('invite', 'bob');
  await said('/invite failed: not a user ID: bob');
  await holds('/invite bob');
  // It is a command still, with the caret at its end.
  for (let step = 0; step < 'bob'.length; step += 1) {
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.press('Backspace');
  }
  await page.keyboard.type(BOB);
  const from = await send();
  assert.equal((await made(from, 'room.invite'))[0].userId, BOB);
  await holds('');
});

await check('unless something else is written by then: the notice says it', async () => {
  await app('hold', 'room.invite');
  await run('invite', `${BOB} -r for the plan`);
  await page.keyboard.type('Meanwhile');
  await app('answer', 'room.invite', {
    error: { code: 'forbidden', message: 'You are not allowed to do this here' },
  });
  await app('release', 'room.invite');
  const notice = page.getByText(`You typed: /invite ${BOB} -r for the plan`);
  await notice.waitFor();
  await holds('Meanwhile');
  // It is the only place that has it, so it stays until it is closed.
  await page.waitForTimeout(4500);
  assert.ok(await notice.isVisible());
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await notice.waitFor({ state: 'detached' });
});

await check('and in the room it was typed in, also when another is open', async () => {
  await app('hold', 'room.invite');
  await run('invite', BOB);
  await page.getByText('Lighthouse', { exact: true }).first().click();
  await holds('');
  await app('answer', 'room.invite', {
    error: { code: 'forbidden', message: 'You are not allowed to do this here' },
  });
  await app('release', 'room.invite');
  await page.waitForTimeout(500);
  assert.equal(await page.getByText(/^\/invite failed/).count(), 0);
  await holds('');
  await page.getByText('Harbor', { exact: true }).first().click();
  await said(/^\/invite failed/);
  await holds(`/invite ${BOB}`);
});

const unhandled = await page.evaluate(() => window.mockBackend.unhandled());
await browser.close();
assert.deepEqual(errors, []);
assert.deepEqual(unhandled, []);
assert.deepEqual(failed, [], `${failed.length} of ${checks} checks failed`);
console.log(`${checks} slash command checks passed.`);
