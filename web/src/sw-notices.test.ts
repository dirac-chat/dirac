import assert from 'node:assert/strict';
import test from 'node:test';
import { addressForNotice, noticeInAddress, noticeOpens, openNotice } from './sw-notices';

const opens = {
  account: '@me:example.org',
  opens: 'room' as const,
  roomId: '!a:example.org',
  eventId: '$e&1',
};

test('an address carries what a click opens and loses it again', () => {
  const address = addressForNotice('https://chat.example.org/app/?x=1#/home/', opens);
  assert.deepEqual(noticeInAddress(address), {
    rest: 'https://chat.example.org/app/?x=1#/home/',
    opens,
  });
  assert.equal(noticeInAddress('https://chat.example.org/#/home/?notice=1'), undefined);
  assert.deepEqual(noticeInAddress('https://chat.example.org/?notice=%7B'), {
    rest: 'https://chat.example.org/',
    opens: undefined,
  });
});

test('only what names an account and a place is opened', () => {
  assert.deepEqual(noticeOpens({ account: '@me:example.org', opens: 'invites', roomId: 7 }), {
    account: '@me:example.org',
    opens: 'invites',
  });
  [
    null,
    'room',
    {},
    { account: 1, opens: 'invites' },
    { account: '@me:example.org', opens: 'https://example.com' },
    { account: '@me:example.org', opens: 'room' },
  ].forEach((value) => assert.equal(noticeOpens(value), undefined));
});

/** An open page; one of an older version hears the click and says nothing. */
const page = (name: string, log: string[], { focused = false, takes = true } = {}) => ({
  focused,
  visibilityState: 'visible' as const,
  focus: async () => {
    log.push(`focus ${name}`);
    return undefined as never;
  },
  postMessage: (_: unknown, ports?: unknown) => {
    log.push(`ask ${name}`);
    if (takes) (ports as MessagePort[])[0].postMessage(true);
    (ports as MessagePort[])[0].close();
  },
});

test('a click goes to the page in use, and to one page only', async () => {
  const log: string[] = [];
  await openNotice(opens, [page('back', log), page('front', log, { focused: true })], async () =>
    log.push('open')
  );
  assert.deepEqual(log, ['ask front', 'focus front']);
});

test('pages of an older version leave a click to a new page', async () => {
  const log: string[] = [];
  await openNotice(opens, [page('old', log, { takes: false })], async () => log.push('open'));
  assert.deepEqual(log, ['ask old', 'open']);
});
