import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AccountSettings, SettingsOf, SettingsOffered } from '../../../backend/protocol.gen';
import {
  type Ask,
  type Entries,
  type Known,
  type You,
  accountsAre,
  asks,
  begin,
  changed,
  differsFrom,
  follow,
  heard,
  join,
  keepApart,
  offered,
  others,
  readYou,
  sawOther,
  shownOf,
  stored,
} from './follow';
import type { SettingName } from './values';

const ANN = '@ann:example.org';
const WORK = '@ann:example.com';
const NOW = 1_800_000_000_000;

const part = (values?: Record<string, unknown>, more: Partial<SettingsOf> = {}): SettingsOf => ({
  values: (values ?? {}) as SettingsOf['values'],
  kept:
    values === undefined ? 'unknown' : (Object.keys(values).length > 0 && 'something') || 'nothing',
  state: 'together',
  differs: [],
  careful: false,
  waiting: false,
  ...more,
});

/** What an account's backend says: nothing of a part that is left out. */
const says = (
  you?: Record<string, unknown>,
  youPrivate: Record<string, unknown> | undefined = you && {},
  more: Partial<SettingsOf> = {},
  exploreServers: string[] = []
): AccountSettings => ({
  you: part(you, more),
  youPrivate: part(youPrivate, exploreServers.length > 0 ? { kept: 'something' } : {}),
  account: part({}),
  accountPrivate: part({}),
  keywords: [],
  exploreServers,
});
/** The same with nothing but added servers. */
const lists = (...servers: string[]) => says({}, {}, {}, servers);

const knows = (...entries: [string, AccountSettings][]): Known => new Map(entries);
const states = (you: You) => [you.halves.you.state, you.halves.youPrivate.state];
const show = (you: You, ...names: SettingName[]) => names.map((name) => shownOf(you.own, name));
const answer = (outcome: SettingsOffered['outcome'], differs: string[] = []): SettingsOffered => ({
  outcome,
  differs,
});
const offers = (list: Ask[]) => list.filter((one) => one.ask === 'offer');
const sets = (list: Ask[]) => list.filter((one) => one.ask === 'set');

/** Asks what there is to ask, as if every backend answered `answers` in turn. */
const settle = (you: You, known: Known, ...answers: SettingsOffered[]): You =>
  asks(you, known, NOW).reduce((soFar, one) => {
    if (one.ask === 'offer') {
      const next = answers.shift();
      assert.ok(next, `an offer of ${one.part} nobody expected`);
      return offered(soFar, one.account, one.part, next);
    }
    return one.ask === 'set' ? stored(soFar, one.account, one.changes) : soFar;
  }, you);

test('a new device takes the settings of the account it signs in to', () => {
  let you = begin({}, []);
  assert.deepEqual(states(you), ['alone', 'alone']);
  you = accountsAre(you, [ANN]);
  assert.deepEqual(states(you), ['starting', 'starting']);
  // Nothing is known, then only that; the default shows meanwhile.
  you = heard(you, ANN, knows([ANN, says()]));
  assert.deepEqual(states(you), ['starting', 'starting']);
  assert.deepEqual(show(you, 'theme', 'askBeforeLinks'), ['system', true]);
  const known = knows([ANN, says({ theme: 'dark' }, { askBeforeLinks: false })]);
  you = heard(you, ANN, known);
  assert.deepEqual(states(you), ['together', 'together']);
  assert.deepEqual(show(you, 'theme', 'askBeforeLinks'), ['dark', false]);
  assert.deepEqual(asks(you, known, NOW), []);
});

test('a new account keeps the defaults, and nothing is written before a change', () => {
  const known = knows([ANN, says({})]);
  let you = heard(accountsAre(begin({}, []), [ANN]), ANN, known);
  assert.deepEqual(states(you), ['together', 'together']);
  assert.deepEqual(asks(you, known, NOW), []);
  you = changed(you, 'monochrome', true, NOW - 300);
  assert.deepEqual(show(you, 'monochrome'), [true]);
  assert.deepEqual(asks(you, known, NOW), [
    {
      ask: 'set',
      account: ANN,
      names: ['monochrome'],
      changes: [{ key: 'monochrome', value: true, age: 300 }],
    },
  ]);
  you = settle(you, known);
  assert.deepEqual(asks(you, known, NOW), []);
});

test('what another device changed shows, and what is on its way does not go back', () => {
  let known = knows([ANN, says({ theme: 'dark' })]);
  let you = heard(accountsAre(begin({}, []), [ANN]), ANN, known);
  const before = you;
  assert.equal(heard(you, ANN, known), before, 'nothing new changes nothing');
  you = changed(you, 'theme', 'light', NOW);
  // Said by the backend before it heard of the change.
  you = heard(you, ANN, knows([ANN, says({ theme: 'dark', monochrome: true })]));
  assert.deepEqual(show(you, 'theme', 'monochrome'), ['light', true]);
  you = settle(you, known);
  known = knows([ANN, says({ theme: 'light' })]);
  you = heard(you, ANN, known);
  assert.deepEqual(show(you, 'theme', 'monochrome'), ['light', false]);
  // Changed again while the first change was being stored.
  const [first] = sets(asks(changed(you, 'theme', 'dark', NOW), known, NOW));
  you = changed(changed(you, 'theme', 'dark', NOW), 'theme', null, NOW + 5);
  assert.ok(first.ask === 'set');
  you = stored(you, ANN, first.changes);
  assert.deepEqual(you.waiting, ['theme']);
});

test('a value of a newer version leaves what showed', () => {
  let you = heard(accountsAre(begin({}, []), [ANN]), ANN, knows([ANN, says({ theme: 'dark' })]));
  you = heard(you, ANN, knows([ANN, says({ theme: 'sepia' })]));
  assert.deepEqual(show(you, 'theme'), ['dark']);
  assert.deepEqual(states(you), ['together', 'together']);
});

test('the first start of this version gives the account what was chosen', () => {
  let you = begin({ theme: { v: 'dark' } }, [ANN, WORK]);
  assert.equal(you.follows, ANN);
  assert.deepEqual(asks(you, knows([ANN, says()]), NOW), [], 'not known yet what it has');
  const known = knows([ANN, says({})]);
  you = heard(you, ANN, known);
  const [offer] = offers(asks(you, known, NOW));
  assert.ok(offer.ask === 'offer' && offer.part === 'you');
  const one = (key: string) => offer.values.find((value) => value.key === key);
  assert.deepEqual(one('theme'), { key: 'theme', value: 'dark', chosen: true });
  assert.deepEqual(one('monochrome'), { key: 'monochrome', value: false, chosen: false });
  assert.deepEqual(show(you, 'theme'), ['dark']);
  you = settle(you, known, answer('given'));
  assert.deepEqual(states(you), ['together', 'together']);
  // What the backend said before it had them is no news.
  you = heard(you, ANN, known);
  assert.deepEqual(show(you, 'theme'), ['dark']);
  you = settle(you, known);
  you = heard(you, ANN, knows([ANN, says({ theme: 'dark' })]));
  assert.deepEqual(show(you, 'theme'), ['dark']);
  assert.deepEqual(asks(you, known, NOW), []);
});

test('a device set up differently keeps its screen until the user chooses', () => {
  let known = knows([ANN, says({ theme: 'light', monochrome: true })]);
  let you = heard(begin({ theme: { v: 'dark' } }, [ANN]), ANN, known);
  you = settle(you, known, answer('differs', ['monochrome', 'theme']));
  assert.deepEqual(states(you), ['undecided', 'together']);
  assert.deepEqual([...(you.halves.you.differs ?? [])].sort(), ['monochrome', 'theme']);
  assert.deepEqual(show(you, 'theme', 'monochrome'), ['dark', false]);
  // Neither side's changes cross.
  you = changed(you, 'markdown', false, NOW);
  known = knows([ANN, says({ theme: 'light', monochrome: true, pictureNameColors: true })]);
  you = heard(you, ANN, known);
  assert.deepEqual(asks(you, known, NOW), []);
  assert.deepEqual(show(you, 'markdown', 'pictureNameColors'), [false, false]);

  // The same as the others.
  const joined = heard(join(you), ANN, known);
  assert.deepEqual(states(joined), ['together', 'together']);
  assert.deepEqual(show(joined, 'theme', 'monochrome', 'markdown', 'pictureNameColors'), [
    'light',
    true,
    true,
    true,
  ]);

  // Or apart, for good.
  let apart = heard(keepApart(you), ANN, known);
  apart = changed(apart, 'theme', null, NOW);
  assert.deepEqual(states(apart), ['apart', 'apart']);
  assert.deepEqual(asks(apart, known, NOW), []);
  assert.deepEqual(show(apart, 'theme', 'monochrome'), ['system', false]);
  // And together again, where the account has nothing: it gets these.
  const none = knows([ANN, says({})]);
  const back = heard(join(changed(apart, 'theme', 'dark', NOW)), ANN, none);
  assert.deepEqual(show(back, 'theme'), ['dark']);
  assert.equal(offers(asks(back, none, NOW)).length, 1, 'the private half has nothing');
});

test('a difference that ends by itself ends the question', () => {
  const known = knows([ANN, says({ theme: 'light' })]);
  let you = heard(begin({ theme: { v: 'dark' } }, [ANN]), ANN, known);
  you = settle(you, known, answer('differs', ['theme']));
  // By one word: there may be no other for a long time.
  you = heard(you, ANN, knows([ANN, says({ theme: 'dark' })]));
  assert.deepEqual(states(you), ['together', 'together']);
  assert.deepEqual(show(you, 'theme'), ['dark']);
});

test('two devices that gave at the same moment: the first one is asked', () => {
  const none = knows([ANN, says({})]);
  let you = heard(begin({ theme: { v: 'dark' } }, [ANN]), ANN, none);
  you = settle(settle(you, none, answer('given')), none);
  // The backend found another device's set in the place of this one's.
  const theirs = knows([ANN, says({ monochrome: true }, {}, { state: 'undecided' })]);
  you = heard(you, ANN, theirs);
  assert.deepEqual(states(you), ['undecided', 'together']);
  assert.deepEqual(show(you, 'theme', 'monochrome'), ['dark', false]);
  const joining = heard(join(you), ANN, theirs);
  assert.deepEqual(asks(joining, theirs, NOW), [
    { ask: 'choose', account: ANN, part: 'you', choice: 'together' },
  ]);
  const joined = heard(joining, ANN, knows([ANN, says({ monochrome: true })]));
  assert.deepEqual(show(joined, 'theme', 'monochrome'), ['system', true]);
  assert.deepEqual(asks(keepApart(you), theirs, NOW), [
    { ask: 'choose', account: ANN, part: 'you', choice: 'apart' },
  ]);
});

test('a second account changes nothing, and its different settings are told of once', () => {
  const known = knows([ANN, says({ theme: 'dark' })], [WORK, says({ theme: 'light' })]);
  let you = heard(accountsAre(begin({}, []), [ANN]), ANN, known);
  you = heard(accountsAre(you, [ANN, WORK]), WORK, known);
  assert.equal(you.follows, ANN);
  assert.deepEqual(show(you, 'theme'), ['dark']);
  assert.deepEqual(others(you, known), [{ account: WORK, seen: false }]);
  you = sawOther(you, WORK);
  assert.deepEqual(others(you, known), [{ account: WORK, seen: true }]);
  const same = knows([ANN, says({ theme: 'dark' })], [WORK, says({ theme: 'dark' })]);
  assert.deepEqual(others(you, same), []);
});

test('with nothing chosen anywhere the account that has settings is followed', () => {
  const known = knows([ANN, says({})], [WORK, says({ theme: 'dark' })]);
  let you = heard(accountsAre(begin({}, []), [ANN, WORK]), ANN, known);
  you = heard(you, WORK, known);
  assert.equal(you.follows, WORK);
  assert.deepEqual(states(you), ['together', 'together']);
  assert.deepEqual(show(you, 'theme'), ['dark']);
});

test('the settings go to the next account with the next change, without their times', () => {
  let known = knows([ANN, says({ theme: 'dark' }, { askBeforeLinks: false })], [WORK, says({})]);
  let you = heard(accountsAre(begin({}, []), [ANN, WORK]), ANN, known);
  you = changed(you, 'pictureNameColors', true, NOW - 1000);
  you = settle(you, known);
  known = knows([WORK, says({})]);
  you = heard(accountsAre(you, [WORK]), WORK, known);
  assert.equal(you.follows, WORK);
  assert.deepEqual(states(you), ['together', 'together']);
  assert.deepEqual(show(you, 'theme', 'pictureNameColors', 'askBeforeLinks'), [
    'dark',
    true,
    false,
  ]);
  assert.deepEqual(asks(you, known, NOW), [], 'only with the next change');

  you = changed(you, 'monochrome', true, NOW - 5);
  const list = asks(you, known, NOW);
  assert.equal(list.length, 1);
  const [offer] = offers(list);
  assert.ok(offer.ask === 'offer' && offer.part === 'you');
  const chosen = offer.values.filter((value) => value.chosen);
  assert.deepEqual(
    chosen.sort((a, b) => (a.key < b.key ? -1 : 1)),
    [
      { key: 'monochrome', value: true, chosen: true, age: 5 },
      { key: 'pictureNameColors', value: true, chosen: true },
      { key: 'theme', value: 'dark', chosen: true },
    ]
  );
  you = settle(you, known, answer('given'));
  assert.deepEqual(sets(asks(you, known, NOW)).length, 1, 'and the change itself');
  you = settle(you, known);
  assert.deepEqual(asks(you, known, NOW), []);
  assert.equal(you.halves.youPrivate.how, 'hand', 'nothing private was changed');
});

test('the next account with settings of its own is compared', () => {
  const start = (own: Entries) => {
    const known = knows([ANN, says({})]);
    let you = heard(accountsAre(begin({}, []), [ANN, WORK]), ANN, known);
    Object.entries(own).forEach(([name, entry]) => {
      you = changed(you, name as SettingName, entry?.v, NOW);
    });
    return settle(you, known);
  };
  const known = knows([WORK, says({ theme: 'dark' })]);
  let same = heard(accountsAre(start({ theme: { v: 'dark' } }), [WORK]), WORK, known);
  same = settle(same, known, answer('joined'));
  assert.deepEqual(states(same), ['together', 'together']);
  let other = heard(accountsAre(start({ theme: { v: 'light' } }), [WORK]), WORK, known);
  other = settle(other, known, answer('differs', ['theme']));
  assert.equal(other.halves.you.state, 'undecided');
  assert.deepEqual(show(other, 'theme'), ['light']);
});

test('after the last sign-out the look stays and is nobody s', () => {
  const known = knows([ANN, says({ theme: 'dark' }, { askBeforeLinks: false })]);
  let you = heard(accountsAre(begin({}, []), [ANN]), ANN, known);
  you = accountsAre(you, []);
  assert.deepEqual(states(you), ['alone', 'alone']);
  assert.deepEqual(show(you, 'theme', 'askBeforeLinks'), ['dark', true], 'nothing private');
  // Someone without settings: only what they change themselves goes up.
  const none = knows([WORK, says({})]);
  let next = heard(accountsAre(you, [WORK]), WORK, none);
  assert.deepEqual(show(next, 'theme'), ['dark']);
  next = changed(next, 'monochrome', true, NOW);
  const list = asks(next, none, NOW);
  assert.deepEqual(
    list.map((one) => (one.ask === 'set' ? one.names : one.ask)),
    [['monochrome']]
  );
  next = settle(next, none);
  next = heard(next, WORK, knows([WORK, says({ monochrome: true })]));
  assert.deepEqual(show(next, 'theme', 'monochrome'), ['dark', true]);
  // Someone with settings: theirs.
  const theirs = heard(accountsAre(you, [WORK]), WORK, knows([WORK, says({ monochrome: true })]));
  assert.deepEqual(show(theirs, 'theme', 'monochrome'), ['system', true]);
});

test('kept in another account: its settings, or these where it has none', () => {
  const known = knows(
    [ANN, says({ theme: 'dark' })],
    [WORK, says({ theme: 'light', monochrome: true })]
  );
  const you = heard(accountsAre(begin({}, []), [ANN, WORK]), ANN, known);
  const moved = heard(follow(you, WORK), WORK, known);
  assert.equal(moved.follows, WORK);
  assert.deepEqual(show(moved, 'theme', 'monochrome'), ['light', true]);
  const none = knows([ANN, says({ theme: 'dark' })], [WORK, says({})]);
  const given = heard(follow(you, WORK), WORK, none);
  assert.deepEqual(show(given, 'theme'), ['dark']);
  const [offer] = offers(asks(given, none, NOW));
  assert.ok(offer.ask === 'offer' && offer.account === WORK);
});

test('the private half waits for its key while the open one goes on', () => {
  const known = knows([ANN, { ...says({ theme: 'dark' }), youPrivate: part() }]);
  let you = heard(accountsAre(begin({}, []), [ANN]), ANN, known);
  assert.deepEqual(states(you), ['together', 'starting']);
  you = changed(you, 'askBeforeLinks', false, NOW);
  assert.deepEqual(show(you, 'askBeforeLinks'), [false], 'it applies here at once');
  assert.deepEqual(asks(you, known, NOW), []);
  const opened = knows([ANN, says({ theme: 'dark' }, {})]);
  you = heard(you, ANN, opened);
  const [set] = sets(asks(you, opened, NOW));
  assert.ok(set.ask === 'set');
  assert.deepEqual(set.names, ['askBeforeLinks']);
});

test('each added server is a change of its own, in the order of adding', () => {
  let known = knows([ANN, lists('one.example', 'two.example')]);
  let you = heard(accountsAre(begin({}, []), [ANN]), ANN, known);
  assert.deepEqual(show(you, 'exploreServers'), [['one.example', 'two.example']]);
  assert.equal(heard(you, ANN, known), you, 'nothing new changes nothing');

  assert.equal(changed(you, 'exploreServers', ['one.example', 'two.example'], NOW), you);
  you = changed(you, 'exploreServers', ['two.example', 'four.example'], NOW - 100);
  assert.deepEqual(show(you, 'exploreServers'), [['two.example', 'four.example']]);
  // Another device added one meanwhile, and the backend has not heard of this change.
  known = knows([ANN, lists('one.example', 'two.example', 'three.example')]);
  you = heard(you, ANN, known);
  const shown = ['two.example', 'three.example', 'four.example'];
  assert.deepEqual(show(you, 'exploreServers'), [shown]);
  assert.deepEqual(asks(you, known, NOW), [
    {
      ask: 'set',
      account: ANN,
      names: ['exploreServer:one.example', 'exploreServer:four.example'],
      changes: [
        { key: 'exploreServer:one.example', value: null, age: 100 },
        { key: 'exploreServer:four.example', value: true, age: 100 },
      ],
    },
  ]);
  you = settle(you, known);
  assert.deepEqual(you.waiting, []);
  known = knows([ANN, lists(...shown)]);
  you = heard(you, ANN, known);
  assert.deepEqual(show(you, 'exploreServers'), [shown]);
  assert.ok(!('exploreServer:one.example' in you.own), 'one taken away leaves nothing here');
  // Taken away and added again: at the end, here as in the account.
  you = changed(you, 'exploreServers', shown.slice(1), NOW);
  you = changed(you, 'exploreServers', [...shown.slice(1), shown[0]], NOW + 1);
  assert.deepEqual(show(you, 'exploreServers'), [[...shown.slice(1), shown[0]]]);
  // The account's order goes before.
  you = heard(settle(you, known), ANN, knows([ANN, lists('four.example', 'two.example')]));
  assert.deepEqual(show(you, 'exploreServers'), [['four.example', 'two.example']]);
});

test('added servers are given in their order, and differ as one setting', () => {
  const own: Entries = { exploreServers: { v: ['two.example', 'one.example'] } };
  const you = begin(own, [ANN]);
  assert.deepEqual(states(you), ['starting', 'starting']);
  const nothing = knows([ANN, says({})]);
  const offer = offers(asks(heard(you, ANN, nothing), nothing, NOW)).find(
    (one) => one.ask === 'offer' && one.part === 'youPrivate'
  );
  assert.ok(offer?.ask === 'offer');
  assert.deepEqual(
    offer.values.filter(({ chosen }) => chosen),
    ['exploreServer:two.example', 'exploreServer:one.example'].map((key) => ({
      key,
      value: true,
      chosen: true,
    }))
  );
  const given = offered(heard(you, ANN, nothing), ANN, 'youPrivate', answer('given'));
  assert.deepEqual(given.waiting, ['exploreServer:two.example', 'exploreServer:one.example']);

  const known = knows([ANN, lists('two.example', 'three.example')]);
  const differs = ['exploreServer:one.example', 'exploreServer:three.example'];
  const asked = offered(heard(you, ANN, known), ANN, 'youPrivate', answer('differs', differs));
  assert.deepEqual(asked.halves.youPrivate, { state: 'undecided', differs: ['exploreServers'] });
  assert.deepEqual(show(asked, 'exploreServers'), [['two.example', 'one.example']]);
  assert.deepEqual(heard(asked, ANN, known).halves.youPrivate, asked.halves.youPrivate);
  const joined = heard(join(asked), ANN, known);
  assert.deepEqual(show(joined, 'exploreServers'), [['two.example', 'three.example']]);
});

test('added servers are kept with the account, and go with the last one', () => {
  const known = knows([ANN, lists('one.example')]);
  const you = heard(accountsAre(begin({}, []), [ANN]), ANN, known);
  const raw = JSON.parse(JSON.stringify(changed(you, 'exploreServers', ['two.example'], NOW)));
  const read = readYou(raw);
  assert.ok(read);
  assert.deepEqual(show(read, 'exploreServers'), [['two.example']]);
  assert.deepEqual(read.waiting, ['exploreServer:one.example', 'exploreServer:two.example']);
  assert.deepEqual(show(accountsAre(read, []), 'exploreServers'), [[]]);
});

test('of two devices that gave at once, the one whose settings stand is asked no more', () => {
  const own: Entries = { theme: { v: 'light', at: NOW - 5 }, monochrome: { v: true, at: NOW - 5 } };
  const none = knows([ANN, says({})]);
  let you = settle(heard(begin(own, [ANN]), ANN, none), none, answer('given'));
  // The other's came by first, but this one's were written last.
  you = heard(you, ANN, knows([ANN, says({ theme: 'dark' }, {}, { state: 'undecided' })]));
  assert.deepEqual(states(you), ['undecided', 'together']);
  const mine = says({ theme: 'light', monochrome: true });
  // The backend may still hold the question: it is told first, once.
  const held = knows([ANN, { ...mine, you: { ...mine.you, state: 'undecided' } }]);
  const waits = heard(you, ANN, held);
  assert.deepEqual(states(waits), ['starting', 'together']);
  assert.deepEqual(asks(waits, held, NOW), [
    { ask: 'choose', account: ANN, part: 'you', choice: 'together' },
  ]);
  you = heard(you, ANN, knows([ANN, mine]));
  assert.deepEqual(states(you), ['together', 'together'], 'by this word alone');
  assert.deepEqual(show(you, 'theme', 'monochrome'), ['light', true]);
  assert.deepEqual(offers(asks(you, knows([ANN, mine]), NOW)), []);
});

test('while the backend does not know whether to ask, nothing changes here', () => {
  const mine = says({ theme: 'dark' }, { askBeforeLinks: false });
  let you = heard(begin({}, [ANN]), ANN, knows([ANN, mine]));
  const before = you;
  const theirs = { monochrome: true };
  const says_ = (state: SettingsOf['state']) => {
    const said = says(theirs, {}, { state });
    return knows([ANN, { ...said, youPrivate: { ...said.youPrivate, state } }]);
  };
  you = heard(you, ANN, says_('starting'));
  assert.equal(you, before);
  assert.deepEqual(asks(you, says_('starting'), NOW), []);
  you = heard(you, ANN, says_('undecided'));
  assert.deepEqual(states(you), ['undecided', 'undecided']);
  assert.deepEqual(you.halves.you.differs, ['theme', 'monochrome']);
  assert.deepEqual(show(you, 'theme', 'askBeforeLinks'), ['dark', false]);
});

test('added servers and the time zone are not handed to the next account', () => {
  const ann = lists('home.ann.example');
  ann.youPrivate.values = { timeZone: 'America/Chicago', clock24: true };
  const start = heard(begin({}, [ANN, WORK]), ANN, knows([ANN, ann]));
  let you = accountsAre(start, [WORK]);
  const none = knows([WORK, says({})]);
  you = heard(you, WORK, none);
  // The time zone goes on showing here; the servers were the account's.
  assert.deepEqual(show(you, 'timeZone', 'clock24', 'exploreServers'), [
    'America/Chicago',
    true,
    [],
  ]);
  you = changed(you, 'askBeforeLinks', false, NOW);
  const offered_ = (one: You, known: Known) =>
    offers(asks(one, known, NOW)).flatMap((ask) => (ask.ask === 'offer' ? ask.values : []));
  const handed = offered_(you, none);
  assert.deepEqual(
    handed
      .filter(({ chosen }) => chosen)
      .map(({ key }) => key)
      .sort(),
    ['askBeforeLinks', 'clock24']
  );
  assert.ok(!handed.some(({ key }) => key === 'timeZone' || key.startsWith('exploreServer')));
  you = settle(you, none, answer('given'));
  assert.deepEqual([...you.waiting].sort(), ['askBeforeLinks', 'clock24']);
  you = settle(you, none);
  you = heard(you, WORK, knows([WORK, says({}, { askBeforeLinks: false, clock24: true })]));
  assert.deepEqual(show(you, 'timeZone'), ['America/Chicago']);
  assert.deepEqual(states(you), ['together', 'together']);

  // With settings of its own it is compared, and the time zone is no question.
  const same = knows([WORK, says({}, { clock24: true })]);
  const compared = heard(accountsAre(start, [WORK]), WORK, same);
  assert.ok(!offered_(compared, same).some(({ key }) => key === 'timeZone'));
  assert.deepEqual(states(settle(compared, same, answer('joined'))), ['together', 'together']);

  // Chosen again here, or when the user says where the settings go, it goes too.
  const chosen = changed(you, 'timeZone', 'America/Denver', NOW);
  assert.deepEqual(chosen.waiting, ['timeZone']);
  const moved = heard(follow(accountsAre(start, [WORK]), WORK), WORK, none);
  const values = offered_(moved, none).filter((one) => one.chosen);
  assert.deepEqual(values.map(({ key }) => key).sort(), ['clock24', 'timeZone']);
});

/** A device whose time zone stayed when the account it was kept in signed out. */
const leftWithZone = (youPrivate: Record<string, unknown> = {}) => {
  const ann = says({ theme: 'dark' }, { timeZone: 'America/Chicago', ...youPrivate });
  return accountsAre(heard(begin({}, [ANN, WORK]), ANN, knows([ANN, ann])), [WORK]);
};
const CHICAGO = ['America/Chicago'];

test('an answer to another question leaves the time zone of this device', () => {
  // Nothing else is encrypted, and the open settings differ.
  const light = knows([WORK, says({ theme: 'light' })]);
  let you = heard(leftWithZone(), WORK, light);
  you = settle(you, light, answer('differs', ['theme']));
  assert.deepEqual(states(you), ['undecided', 'together']);
  you = heard(join(you), WORK, light);
  assert.deepEqual(show(you, 'theme'), ['light']);
  assert.deepEqual(show(you, 'timeZone'), CHICAGO);
  you = heard(join(you), WORK, light);
  assert.deepEqual(show(you, 'timeZone'), CHICAGO);
  assert.deepEqual(asks(you, light, NOW), [], 'and no account is told of it');

  // The rest of the encrypted ones is in question, and the user goes by
  // the account's: it has no time zone, and was not said to.
  const deleted = knows([WORK, says({}, { showDeleted: true })]);
  you = heard(leftWithZone({ showDeleted: true, clock24: true }), WORK, deleted);
  you = settle(you, deleted, answer('differs', ['clock24']));
  assert.deepEqual(differsFrom(you, 'youPrivate', says({}, { showDeleted: true })), ['clock24']);
  you = heard(join(you), WORK, deleted);
  assert.deepEqual(states(you)[1], 'together');
  assert.deepEqual(show(you, 'clock24', 'showDeleted', 'timeZone'), [false, true, ...CHICAGO]);

  // Later the account gets one: that is a change as any.
  const tokyo = knows([WORK, says({}, { showDeleted: true, timeZone: 'Asia/Tokyo' })]);
  assert.deepEqual(show(heard(you, WORK, tokyo), 'timeZone'), ['Asia/Tokyo']);
});

test('a time zone the next account has otherwise is asked about', () => {
  const tokyo = knows([WORK, says({}, { timeZone: 'Asia/Tokyo' })]);
  const you = heard(leftWithZone(), WORK, tokyo);
  assert.deepEqual(you.halves.youPrivate, { state: 'undecided', differs: ['timeZone'] });
  assert.deepEqual(show(you, 'timeZone'), CHICAGO);
  assert.ok(
    !offers(asks(you, tokyo, NOW)).some((one) => one.ask === 'offer' && one.part !== 'you')
  );
  assert.deepEqual(show(heard(keepApart(you), WORK, tokyo), 'timeZone'), CHICAGO);
  assert.deepEqual(show(heard(join(you), WORK, tokyo), 'timeZone'), ['Asia/Tokyo']);
  // The same one is no question.
  const chicago = knows([WORK, says({}, { timeZone: 'America/Chicago' })]);
  const same = settle(heard(leftWithZone(), WORK, chicago), chicago, answer('joined'));
  assert.deepEqual(states(same)[1], 'together');
  // A question that ends by itself gives the account nothing.
  const none = knows([WORK, says({})]);
  const ended = heard(you, WORK, none);
  assert.deepEqual(states(ended)[1], 'together');
  assert.deepEqual(show(ended, 'timeZone'), CHICAGO);
  assert.deepEqual(offers(asks(ended, none, NOW)), []);
});
