import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AccountSettings, SettingsOf } from '../../../backend/protocol.gen';
import {
  type AccountKept,
  accountApart,
  accountAsks,
  accountChanged,
  accountDiffers,
  accountHeard,
  accountJoined,
  accountOffered,
  accountShown,
  accountStored,
  readAccount,
  unknownAccount,
} from './ofAccount';
import type { SettingName } from './values';

const ANN = '@ann:example.org';
const NOW = 1_800_000_000_000;

const part = (values: Record<string, unknown>, careful = false): SettingsOf => ({
  values: values as SettingsOf['values'],
  kept: 'something',
  settled: true,
  state: 'together',
  differs: [],
  careful,
  waiting: false,
});
const says = (
  account: Record<string, unknown>,
  accountPrivate: Record<string, unknown> = {},
  keywords: string[] = [],
  careful = false
): AccountSettings => ({
  you: part({}),
  youPrivate: part({}),
  account: part(account),
  accountPrivate: part(accountPrivate, careful),
  keywords,
  exploreServers: [],
});
const show = (kept: AccountKept, name: SettingName) => accountShown(kept, name).value;
const changesOf = (kept: AccountKept) => {
  const [one] = accountAsks(ANN, kept, false, NOW);
  assert.ok(one?.ask === 'set');
  return one.changes;
};

test('what the backend says shows, a change at once, and nothing goes back', () => {
  let kept = unknownAccount();
  assert.equal(show(kept, 'levels.dm'), 'notifyLoud');
  kept = accountHeard(kept, says({ 'levels.dm': 'ignore' }, { activity: false }, ['tea']));
  assert.equal(
    accountHeard(kept, says({ 'levels.dm': 'ignore' }, { activity: false }, ['tea'])),
    kept
  );
  assert.deepEqual(
    [show(kept, 'levels.dm'), show(kept, 'activity'), show(kept, 'keywords')],
    ['ignore', false, ['tea']]
  );
  assert.deepEqual(accountAsks(ANN, kept, false, NOW), []);

  kept = accountChanged(kept, 'levels.dm', 'showUnread', NOW - 50);
  kept = accountHeard(kept, says({ 'levels.dm': 'ignore' }, { activity: false }, ['tea']));
  assert.equal(show(kept, 'levels.dm'), 'showUnread');
  const changes = changesOf(kept);
  assert.deepEqual(changes, [{ key: 'levels.dm', value: 'showUnread', age: 50 }]);
  kept = accountStored(kept, changes);
  assert.equal(show(kept, 'levels.dm'), 'showUnread');
  assert.deepEqual(accountAsks(ANN, kept, false, NOW), []);
});

test('a change made while another is being stored is sent as well', () => {
  let kept = accountChanged(unknownAccount(), 'levels.dm', 'ignore', NOW);
  const first = changesOf(kept);
  kept = accountChanged(kept, 'levels.dm', null, NOW + 1);
  kept = accountStored(kept, first);
  assert.deepEqual(changesOf(kept), [{ key: 'levels.dm', value: null, age: 0 }]);
  assert.equal(show(kept, 'levels.dm'), 'notifyLoud');
});

test('keywords are changes of their own, in their order', () => {
  let kept = accountHeard(unknownAccount(), says({}, {}, ['tea', 'milk']));
  kept = accountChanged(kept, 'keywords', ['milk', 'sugar', 'honey'], NOW);
  assert.deepEqual(show(kept, 'keywords'), ['milk', 'sugar', 'honey']);
  assert.deepEqual(
    changesOf(kept).map(({ key, value }) => [key, value]),
    [
      ['keyword:tea', null],
      ['keyword:sugar', true],
      ['keyword:honey', true],
    ]
  );
  // Another device adds one meanwhile: neither is lost.
  kept = accountHeard(kept, says({}, {}, ['tea', 'milk', 'lemon']));
  assert.deepEqual(show(kept, 'keywords'), ['milk', 'lemon', 'sugar', 'honey']);
  kept = accountStored(kept, changesOf(kept));
  assert.deepEqual(show(kept, 'keywords'), ['milk', 'lemon', 'sugar', 'honey']);
});

test('what nobody can say is on its careful side, until it is changed here', () => {
  let kept = accountHeard(unknownAccount(), says({}, {}, [], true));
  assert.deepEqual(accountShown(kept, 'activity'), { value: false, chosen: false, careful: true });
  assert.deepEqual(accountShown(kept, 'keywordMatch').careful, false, 'no side is careful');
  assert.equal(show(kept, 'levels.dm'), 'notifyLoud');
  kept = accountChanged(kept, 'activity', null, NOW);
  assert.deepEqual(accountShown(kept, 'activity'), { value: true, chosen: false, careful: false });
  kept = accountHeard(kept, says({}, {}, [], false));
  assert.equal(show(accountStored(kept, changesOf(kept)), 'activity'), true);
});

test('before the first word of the backend a private choice is on its careful side', () => {
  const careful = { value: false, chosen: false, careful: true };
  // One that just signed in, and one whose copy here is lost or damaged.
  [unknownAccount(), readAccount(null), readAccount({}), readAccount({ careful: 'no' })].forEach(
    (kept) => {
      assert.deepEqual(accountShown(kept, 'activity'), careful);
      const heard = accountHeard(kept, says({}, {}, [], false));
      assert.equal(show(heard, 'activity'), true);
      const again = readAccount(JSON.parse(JSON.stringify(heard)));
      assert.equal(show(again, 'activity'), true, 'known at the next start');
    }
  );
  // One with choices from before accounts kept any goes by those.
  const kept = unknownAccount({ 'levels.dm': { v: 'ignore' } });
  [kept, readAccount(JSON.parse(JSON.stringify(kept)))].forEach((one) =>
    assert.equal(show(one, 'activity'), true)
  );
});

test('what a backend that started over does not know yet stays as this page knew it', () => {
  const known = says({ 'levels.dm': 'ignore' }, { activity: true }, ['tea']);
  const kept = accountHeard(unknownAccount(), known);
  const nothing = (one: AccountSettings, state: SettingsOf['state'] = 'together') => ({
    ...one,
    account: { ...one.account, kept: 'unknown' as const, settled: false, state },
    accountPrivate: { ...one.accountPrivate, kept: 'unknown' as const, settled: false, state },
  });
  const seen = (one: AccountKept) => [
    show(one, 'levels.dm'),
    show(one, 'activity'),
    show(one, 'keywords'),
  ];
  const between = accountHeard(kept, nothing(says({}, {}, [], true)));
  assert.deepEqual(seen(between), ['ignore', true, ['tea']]);
  // Its next word counts, and so do values that are this device's own.
  assert.deepEqual(seen(accountHeard(between, says({}))), ['notifyLoud', true, []]);
  const own = nothing(says({ 'levels.dm': 'showUnread' }, { activity: false }), 'undecided');
  assert.deepEqual(seen(accountHeard(between, own)), ['showUnread', false, []]);
});

test('what this device had is offered whole, and shows until the backend has it', () => {
  let kept = unknownAccount({
    'levels.dm': { v: 'ignore' },
    encryptedPreviews: { v: false },
    'keyword:tea': { v: true },
  });
  // The backend knows of nothing yet: that is no news.
  assert.equal(accountHeard(kept, says({})), kept);
  assert.deepEqual([show(kept, 'levels.dm'), show(kept, 'keywords')], ['ignore', ['tea']]);
  assert.ok(accountShown(kept, 'encryptedPreviews').chosen, 'an answered no is an answer');
  const offers = accountAsks(ANN, kept, true, NOW);
  assert.deepEqual(
    offers.map((one) => one.ask === 'offer' && [one.part, one.later]),
    [
      ['account', true],
      ['accountPrivate', true],
    ]
  );
  const values = offers.flatMap((one) => (one.ask === 'offer' ? one.values : []));
  assert.deepEqual(
    values.filter((value) => value.chosen).map(({ key, value }) => [key, value]),
    [
      ['levels.dm', 'ignore'],
      ['encryptedPreviews', false],
      ['keyword:tea', true],
    ]
  );
  assert.ok(values.some(({ key, chosen }) => key === 'levels.room' && !chosen));
  kept = accountOffered(kept);
  assert.deepEqual([show(kept, 'levels.dm'), show(kept, 'keywords')], ['ignore', ['tea']]);
  assert.deepEqual(accountAsks(ANN, kept, true, NOW), []);
  kept = accountHeard(kept, says({ 'levels.dm': 'showUnread' }));
  assert.deepEqual([show(kept, 'levels.dm'), show(kept, 'keywords')], ['showUnread', []]);
});

test('what a newer version chose is on its careful side, and differs from the other', () => {
  const settings = says({ 'levels.dm': 'whisper' }, { activity: 'contacts' });
  const kept = accountHeard(unknownAccount(), settings);
  assert.deepEqual(accountShown(kept, 'activity'), { value: false, chosen: false, careful: true });
  assert.deepEqual(accountShown(kept, 'levels.dm'), {
    value: 'notifyLoud',
    chosen: false,
    careful: false,
  });
  const differs = (activity: boolean) =>
    accountDiffers(
      accountOffered(unknownAccount({ activity: { v: activity } }), {
        accountPrivate: 'undecided',
      }),
      settings,
      'accountPrivate'
    );
  assert.deepEqual([differs(true), differs(false)], [['activity'], []]);
});

test('parts that a backend leaves with the page are its own, each for itself', () => {
  const offer = {
    'levels.dm': { v: 'ignore' },
    activity: { v: false },
    'keyword:tea': { v: true },
    'keyword:milk': { v: true },
  };
  // Changed while the offer was on its way.
  let kept = accountChanged(unknownAccount(offer), 'keywords', ['milk', 'moon'], NOW);
  kept = accountChanged(kept, 'levels.room', 'ignore', NOW);
  kept = accountOffered(kept, { accountPrivate: 'undecided' });
  const theirs = says({ 'levels.dm': 'showUnread' }, {}, ['comet']);
  kept = accountHeard(kept, theirs);
  assert.deepEqual(
    [show(kept, 'levels.dm'), show(kept, 'levels.room'), show(kept, 'activity')],
    ['showUnread', 'ignore', false]
  );
  assert.deepEqual(show(kept, 'keywords'), ['milk', 'moon']);
  assert.deepEqual(
    changesOf(kept).map(({ key }) => key),
    ['levels.room']
  );
  const again = readAccount(JSON.parse(JSON.stringify(kept)));
  assert.deepEqual(again, kept);
  const joined = accountJoined(kept, theirs, NOW);
  assert.deepEqual(
    [show(joined, 'activity'), joined.offer, joined.own],
    [true, undefined, undefined]
  );
  assert.deepEqual(show(joined, 'keywords'), ['comet', 'milk', 'moon']);

  // What cannot be compared now is not given up for what nobody knows.
  const closed = {
    ...theirs,
    accountPrivate: { ...theirs.accountPrivate, kept: 'unknown' as const },
  };
  const later = accountJoined(accountApart(kept), closed, NOW);
  assert.deepEqual(later.own, { accountPrivate: 'starting' });
  assert.equal(show(later, 'activity'), false);
  assert.deepEqual(
    accountAsks(ANN, later, false, NOW).map((one) => one.ask === 'offer' && one.part),
    ['accountPrivate']
  );
});
