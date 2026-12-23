/* eslint-disable max-classes-per-file */
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import {
  EXPLORE_SERVER_PREFIX,
  KEYWORD_PREFIX,
  SETTINGS,
  type AccountSettings,
  type SettingsOf,
  type SettingsOffered,
  type SettingsPart,
} from '../../../backend/protocol.gen';
import { AccountsLayer, type OldSettings, YOU_KEY, accountSettingsKey } from './layer';
import { shownIn, yourSetIn } from './shown';
import { sameValue } from './same';
import type { SettingName } from './values';

const ANN = '@ann:example.org';
const WORK = '@ann:example.com';
const PARTS: SettingsPart[] = ['you', 'youPrivate', 'account', 'accountPrivate'];

const tick = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

/** What the page's storage holds, for every tab of it. */
class SharedStorage {
  items = new Map<string, string>();

  /** The keys there is no room for. */
  refuses: 'all' | string[] = [];

  getItem(key: string) {
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    if (this.refuses === 'all' || this.refuses.includes(key)) throw new Error('full');
    this.items.set(key, value);
  }

  removeItem(key: string) {
    this.items.delete(key);
  }
}

/** The settings of before, by their new names; null and nothing are the default. */
class OldStore implements OldSettings {
  values: Record<string, unknown> = {};

  answered = new Map<string, boolean>();

  said = (name: SettingName) => this.values[name] ?? undefined;

  put = (values: { [K in SettingName]?: unknown }) => Object.assign(this.values, values);

  previews = (account: string) => this.answered.get(account);

  putPreviews = (account: string, show: boolean) => this.answered.set(account, show);
}

const partOfKey = (key: string): SettingsPart => {
  if (key.startsWith(EXPLORE_SERVER_PREFIX)) return 'you';
  return key.startsWith(KEYWORD_PREFIX)
    ? 'accountPrivate'
    : SETTINGS[key as keyof typeof SETTINGS].part;
};

/** The backend of one account, as far as the page can tell. */
class Backend {
  values: Record<string, unknown> = {};

  known = true;

  state: SettingsOf['state'] = 'together';

  asked: string[] = [];

  fails = false;

  constructor(values: Record<string, unknown> = {}) {
    this.values = values;
  }

  says(): AccountSettings {
    const of = (part: SettingsPart): SettingsOf => {
      const values = Object.fromEntries(
        Object.entries(this.values).filter(([key]) => partOfKey(key) === part)
      ) as SettingsOf['values'];
      return {
        values,
        kept:
          (!this.known && 'unknown') || (Object.keys(values).length > 0 ? 'something' : 'nothing'),
        state: 'together',
        differs: [],
        careful: false,
        waiting: false,
      };
    };
    const [you, youPrivate, account, accountPrivate] = PARTS.map(of);
    const items = (list: string) =>
      Object.keys(this.values)
        .filter((key) => key.startsWith(list))
        .map((key) => key.slice(list.length));
    const [keywords, exploreServers] = [KEYWORD_PREFIX, EXPLORE_SERVER_PREFIX].map(items);
    return { you, youPrivate, account, accountPrivate, keywords, exploreServers };
  }

  put(key: string, value: unknown) {
    if (value === null) delete this.values[key];
    else this.values[key] = value;
  }

  offer(part: SettingsPart, values: { key: string; value: unknown; chosen: boolean }[]) {
    const theirs = Object.keys(this.values).filter((key) => partOfKey(key) === part);
    if (theirs.length === 0) {
      values.filter((one) => one.chosen).forEach((one) => this.put(one.key, one.value));
      return { outcome: 'given', differs: [] } satisfies SettingsOffered;
    }
    const differs = values
      .filter(({ key, value, chosen }) =>
        key in this.values ? !sameValue(this.values[key], value) : chosen
      )
      .map(({ key }) => key);
    const chose = values.some((one) => one.chosen);
    return {
      outcome: chose && differs.length > 0 ? 'differs' : 'joined',
      differs: chose ? differs : [],
    } satisfies SettingsOffered;
  }
}

/** One tab, with the backends of the accounts it speaks to. */
const open = (
  device: { storage: SharedStorage; old: OldStore },
  backends: Map<string, Backend>
) => {
  const layer = new AccountsLayer(device.old, device.storage);
  const of = (account: string) => backends.get(account) as Backend;
  const noted = async <T>(account: string, what: string, act: () => T): Promise<T> => {
    of(account).asked.push(what);
    if (of(account).fails) throw new Error('no');
    return act();
  };
  layer.connect({
    set: (account, { changes }) =>
      noted(account, `set ${changes.map(({ key }) => key).join()}`, () =>
        changes.forEach(({ key, value }) => of(account).put(key, value))
      ),
    offer: (account, { part, values, later }) =>
      noted(account, `offer ${part}${later ? ' later' : ''}`, () =>
        of(account).offer(part, values)
      ),
    choose: (account, { part, choice }) =>
      noted(account, `choose ${part} ${choice}`, () => undefined),
  });
  const show = (name: SettingName, account?: string) =>
    layer.state && shownIn(layer.state, name, account).value;
  /** The backends say what they have, until nobody has anything to ask. */
  const settle = async () => {
    for (let round = 0; round < 6; round += 1) {
      backends.forEach((backend, account) => layer.heard(account, backend.says()));
      // eslint-disable-next-line no-await-in-loop
      await tick();
    }
  };
  return { layer, show, settle };
};

const newDevice = () => ({ storage: new SharedStorage(), old: new OldStore() });

test('the first start offers what was chosen, and no screen changes for it', async () => {
  const device = newDevice();
  device.old.values = { theme: 'dark', 'levels.dm': 'ignore', keywords: ['tea'], activity: false };
  device.old.answered.set(WORK, true);
  const backends = new Map([
    [ANN, new Backend()],
    [WORK, new Backend()],
  ]);
  const { layer, show, settle } = open(device, backends);
  assert.equal(layer.state, undefined, 'nothing is decided before the accounts are known');
  const seen: unknown[] = [];
  layer.subscribe(() =>
    seen.push(
      JSON.stringify([
        show('theme'),
        show('levels.dm', ANN),
        show('levels.dm', WORK),
        show('keywords', ANN),
        show('activity', WORK),
      ])
    )
  );
  layer.accountsAre([ANN, WORK]);
  await settle();
  assert.deepEqual(new Set(seen), new Set(['["dark","ignore","ignore",["tea"],false]']));
  const { theme, ...levels } = backends.get(ANN)?.values ?? {};
  assert.equal(theme, 'dark');
  assert.deepEqual(levels, { 'levels.dm': 'ignore', activity: false, 'keyword:tea': true });
  assert.deepEqual(backends.get(WORK)?.values, { ...levels, encryptedPreviews: true });
  assert.ok(backends.get(WORK)?.asked.includes('offer account later'));
  assert.ok(backends.get(ANN)?.asked.includes('offer account'));
  assert.ok(!backends.get(WORK)?.asked.some((one) => one.startsWith('offer you')));

  // Nothing is offered again: not by a reload, not by another tab.
  backends.forEach((backend) => backend.asked.splice(0));
  const again = open(device, backends);
  assert.equal(again.show('theme'), 'dark', 'at the first render');
  assert.equal(again.show('levels.dm', ANN), 'ignore');
  again.layer.accountsAre([ANN, WORK]);
  await again.settle();
  backends.forEach((backend) => assert.deepEqual(backend.asked, []));
});

test('an account the page has not taken in yet is on its careful side', async () => {
  const device = newDevice();
  const { layer, show, settle } = open(device, new Map([[ANN, new Backend()]]));
  layer.accountsAre([ANN]);
  await settle();
  assert.deepEqual([show('activity', ANN), show('activity', WORK)], [true, false]);
  assert.equal(show('levels.dm', WORK), show('levels.dm', ANN));
});

test('a change shows at once, is asked once, and nothing said before it takes it back', async () => {
  const device = newDevice();
  const ann = new Backend({ theme: 'dark', 'levels.dm': 'ignore' });
  const { layer, show, settle } = open(device, new Map([[ANN, ann]]));
  layer.accountsAre([ANN]);
  await settle();
  const before = ann.says();
  const seen: unknown[] = [];
  layer.subscribe(() => seen.push(`${show('theme')} ${show('levels.dm', ANN)}`));
  layer.set('theme', 'light');
  layer.set('levels.dm', 'showUnread', ANN);
  await tick();
  // On its way since before the change.
  layer.heard(ANN, before);
  await settle();
  assert.deepEqual(new Set(seen.slice(1)), new Set(['light showUnread']));
  assert.deepEqual(
    ann.asked.filter((one) => one.startsWith('set')),
    ['set theme', 'set levels.dm']
  );
  assert.equal(ann.values.theme, 'light');
});

test('a storage that is lost changes nothing that shows, and no account hears of it', async () => {
  const device = newDevice();
  const ann = new Backend({ theme: 'dark', 'levels.dm': 'ignore' });
  const work = new Backend({ 'levels.dm': 'showUnread' });
  const backends = new Map([
    [ANN, ann],
    [WORK, work],
  ]);
  const { layer, show, settle } = open(device, backends);
  layer.accountsAre([ANN, WORK]);
  await settle();
  const shown = () => [show('theme'), show('levels.dm', ANN), show('levels.dm', WORK)];
  assert.deepEqual(shown(), ['dark', 'ignore', 'showUnread']);
  backends.forEach((backend) => backend.asked.splice(0));

  device.storage.items.clear();
  const seen: unknown[] = [];
  layer.subscribe(() => seen.push(JSON.stringify(shown())));
  layer.reload();
  layer.oldChanged();
  await tick();
  assert.deepEqual(new Set(seen), new Set(['["dark","ignore","showUnread"]']));
  assert.equal(device.storage.items.size, 0, 'nothing is written back by itself');
  await settle();
  backends.forEach((backend) => assert.deepEqual(backend.asked, []));

  // The next change goes up alone, and the next start finds everything again.
  layer.set('levels.dm', 'notifyLoud', ANN);
  await settle();
  assert.deepEqual([ann.asked, work.asked], [['set levels.dm'], []]);
  const next = open(device, backends);
  assert.deepEqual(
    [next.show('theme'), next.show('levels.dm', ANN)],
    ['dark', 'notifyLoud'],
    'at the first render'
  );
  next.layer.accountsAre([ANN, WORK]);
  assert.equal(next.show('levels.dm', WORK), 'showUnread');
});

test('two tabs that change something at once both keep it', async () => {
  const device = newDevice();
  const ann = new Backend();
  const backends = new Map([[ANN, ann]]);
  const [a, b] = [open(device, backends), open(device, backends)];
  a.layer.accountsAre([ANN]);
  b.layer.accountsAre([ANN]);
  await a.settle();
  await b.settle();
  // Neither has heard of the other's change.
  a.layer.set('theme', 'dark');
  b.layer.set('monochrome', true);
  a.layer.set('keywords', ['tea'], ANN);
  b.layer.set('keywords', ['tea', 'milk'], ANN);
  a.layer.set('exploreServers', ['one.example']);
  b.layer.set('exploreServers', ['one.example', 'two.example']);
  a.layer.reload();
  assert.deepEqual([a.show('theme'), a.show('monochrome')], ['dark', true]);
  assert.deepEqual(a.show('keywords', ANN), ['tea', 'milk']);
  assert.deepEqual(a.show('exploreServers'), ['one.example', 'two.example']);
  await a.settle();
  await b.settle();
  assert.deepEqual(ann.values, {
    theme: 'dark',
    monochrome: true,
    'keyword:tea': true,
    'keyword:milk': true,
    'exploreServer:one.example': true,
    'exploreServer:two.example': true,
  });
  assert.deepEqual([b.show('theme'), b.show('monochrome')], ['dark', true]);
});

test('an older version finds what shows, and what it changes counts, the private only toward care', async () => {
  const device = newDevice();
  const ann = new Backend({ theme: 'dark', askBeforeLinks: false, 'levels.dm': 'ignore' });
  const work = new Backend({ activity: false, 'levels.dm': 'showUnread' });
  const { layer, show, settle } = open(
    device,
    new Map([
      [ANN, ann],
      [WORK, work],
    ])
  );
  layer.accountsAre([ANN, WORK]);
  await settle();
  const { theme, askBeforeLinks, activity } = device.old.values;
  assert.deepEqual([theme, askBeforeLinks, activity], ['dark', false, false], 'one of them hides');
  assert.equal(device.old.values['levels.dm'], 'ignore', 'the levels of the account followed');
  layer.oldChanged();
  await settle();
  assert.ok(!ann.asked.some((one) => one.startsWith('set')), 'what it gave itself is no news');

  // The older version writes everything it holds, some of it long outdated.
  Object.assign(device.old.values, { theme: 'light', activity: true, askBeforeLinks: true });
  Object.assign(device.old.values, { keywords: ['tea'], keywordMatch: 'substring' });
  layer.oldChanged();
  await settle();
  assert.deepEqual([show('theme'), show('askBeforeLinks')], ['light', true]);
  assert.deepEqual([show('activity', ANN), show('activity', WORK)], [true, false]);
  assert.deepEqual([show('keywords', ANN), show('keywordMatch', ANN)], [['tea'], 'wholeWord']);
  assert.equal(device.old.values.activity, false, 'put right again');
  // Hidden there: hidden everywhere. A word it does not know is not removed.
  Object.assign(device.old.values, { activity: false, keywords: [] });
  device.old.values.theme = undefined;
  layer.set('activity', true, WORK);
  await settle();
  device.old.values.activity = false;
  layer.oldChanged();
  await settle();
  assert.deepEqual([show('activity', ANN), show('activity', WORK)], [false, false]);
  assert.deepEqual([show('keywords', ANN), show('theme')], [['tea'], 'light']);
});

test('what a backend does not take is asked again later', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const device = newDevice();
    const ann = new Backend();
    const { layer, show, settle } = open(device, new Map([[ANN, ann]]));
    layer.accountsAre([ANN]);
    await settle();
    ann.fails = true;
    layer.set('theme', 'dark');
    await tick();
    assert.deepEqual(ann.asked, ['set theme']);
    assert.equal(show('theme'), 'dark');
    ann.fails = false;
    mock.timers.tick(30_000);
    await tick();
    assert.deepEqual(ann.asked, ['set theme', 'set theme']);
    assert.equal(ann.values.theme, 'dark');
  } finally {
    mock.timers.reset();
  }
});

test('an account that goes takes its settings along, and the last one leaves only the look', async () => {
  const device = newDevice();
  const ann = new Backend({ theme: 'dark', askBeforeLinks: false, 'keyword:tea': true });
  const work = new Backend({ 'levels.dm': 'ignore', activity: false });
  const { layer, show, settle } = open(
    device,
    new Map([
      [ANN, ann],
      [WORK, work],
    ])
  );
  layer.accountsAre([ANN, WORK]);
  await settle();
  layer.accountsAre([ANN]);
  assert.equal(device.storage.getItem(accountSettingsKey(WORK)), null);
  assert.notEqual(device.old.values.activity, false, 'nobody hides any more');
  layer.accountsAre([]);
  assert.equal(device.storage.getItem(accountSettingsKey(ANN)), null);
  assert.deepEqual([show('theme'), show('askBeforeLinks')], ['dark', true]);
  assert.ok(!(device.storage.getItem(YOU_KEY) ?? '').includes('tea'));
  const { theme, keywords, askBeforeLinks } = device.old.values;
  assert.deepEqual([theme, keywords, askBeforeLinks], ['dark', null, null]);
  // Who comes next gets none of it.
  const next = new Backend();
  const later = open(device, new Map([[WORK, next]]));
  later.layer.accountsAre([WORK]);
  await later.settle();
  assert.deepEqual(next.values, {});
  assert.equal(later.show('theme'), 'dark');
  assert.deepEqual(later.show('keywords', WORK), []);
});

test('an account that signs in later starts with its own', async () => {
  const device = newDevice();
  device.old.values = { keywords: ['tea'], 'levels.dm': 'ignore' };
  const backends = new Map([
    [ANN, new Backend()],
    [WORK, new Backend()],
  ]);
  const { layer, show, settle } = open(device, backends);
  layer.accountsAre([ANN]);
  await settle();
  layer.accountsAre([ANN, WORK]);
  await settle();
  assert.deepEqual(backends.get(WORK)?.values, {});
  assert.deepEqual([show('levels.dm', ANN), show('levels.dm', WORK)], ['ignore', 'notifyLoud']);
});

test('a device set up differently is asked once, for all of its settings', async () => {
  const device = newDevice();
  device.old.values = { theme: 'dark' };
  const ann = new Backend({ theme: 'light', askBeforeLinks: false });
  const { layer, show, settle } = open(device, new Map([[ANN, ann]]));
  layer.accountsAre([ANN]);
  await settle();
  assert.ok(layer.state);
  const set = yourSetIn(layer.state);
  assert.deepEqual([set.state, set.keptIn, set.differs], ['undecided', ANN, ['theme']]);
  assert.equal(show('theme'), 'dark');
  layer.join();
  await settle();
  assert.equal(show('theme'), 'light');
  assert.equal(yourSetIn(layer.state).state, 'together');
  layer.keepApart();
  layer.set('theme', 'dark');
  await settle();
  assert.equal(ann.values.theme, 'light');
  assert.equal(yourSetIn(layer.state).state, 'apart');
});

test('a storage that takes nothing loses nothing in this page', async () => {
  const device = newDevice();
  const ann = new Backend();
  const { layer, show, settle } = open(device, new Map([[ANN, ann]]));
  layer.accountsAre([ANN]);
  await settle();
  device.storage.refuses = 'all';
  layer.set('theme', 'dark');
  layer.set('monochrome', true);
  assert.deepEqual([show('theme'), show('monochrome')], ['dark', true]);
  await settle();
  assert.deepEqual(ann.values, { theme: 'dark', monochrome: true });
});

test('what the storage did not take is not undone by what it takes, here or from another tab', async () => {
  const device = newDevice();
  const { layer, show, settle } = open(device, new Map([[ANN, new Backend()]]));
  layer.accountsAre([ANN]);
  await settle();
  device.storage.refuses = [YOU_KEY];
  layer.set('theme', 'dark');
  layer.set('levels.dm', 'ignore', ANN);
  layer.set('monochrome', true);
  const shown = () => [show('theme'), show('monochrome'), show('levels.dm', ANN)];
  assert.deepEqual(shown(), ['dark', true, 'ignore']);
  layer.reload();
  assert.deepEqual(shown(), ['dark', true, 'ignore']);
  // It is written as soon as there is room, with whatever changes next.
  device.storage.refuses = [];
  layer.set('levels.dm', 'showUnread', ANN);
  assert.match(device.storage.items.get(YOU_KEY) ?? '', /"dark"/);
});

test('what is changed while the backend compares counts', async () => {
  const device = newDevice();
  device.old.values = { theme: 'dark', monochrome: true };
  const same = new Backend({ theme: 'dark', monochrome: true });
  const empty = new Backend();
  await Promise.all(
    [same, empty].map(async (ann) => {
      const { layer, show, settle } = open(
        { ...device, storage: new SharedStorage() },
        new Map([[ANN, ann]])
      );
      layer.accountsAre([ANN]);
      layer.heard(ANN, ann.says());
      assert.ok(ann.asked.includes('offer you'));
      layer.set('theme', 'light');
      layer.set('monochrome', false);
      await settle();
      assert.deepEqual([show('theme'), show('monochrome')], ['light', false]);
      assert.deepEqual(ann.values, { theme: 'light' });
    })
  );
});

test('a record that cannot be read starts over, and one value of it goes alone', async () => {
  const device = newDevice();
  const backends = new Map([[ANN, new Backend()]]);
  const first = open(device, backends);
  first.layer.accountsAre([ANN]);
  first.layer.set('monochrome', true);
  first.layer.set('theme', 'dark');
  await first.settle();
  const whole = device.storage.getItem(YOU_KEY) as string;
  const ofAnn = device.storage.getItem(accountSettingsKey(ANN)) as string;

  const start = async (you: string, account = ofAnn) => {
    device.storage.setItem(YOU_KEY, you);
    device.storage.setItem(accountSettingsKey(ANN), account);
    const next = open(device, backends);
    next.layer.accountsAre([ANN]);
    const before = [next.show('monochrome'), next.show('theme')];
    await next.settle();
    // The account has them all the same.
    assert.deepEqual([next.show('monochrome'), next.show('theme')], [true, 'dark'], you);
    assert.equal(next.layer.state?.you.halves.you.state, 'together', you);
    return before;
  };
  const damaged = ['{"you":', '7', 'null', '[]', '{}', '{"you":{"halves":{},"own":{}}}'];
  for (let index = 0; index < damaged.length; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await start(damaged[index]);
  }
  const { you, gave } = JSON.parse(whole);
  const without = {
    ...you,
    own: { ...you.own, theme: 5, monochrome: { v: true }, other: { v: 1 } },
  };
  assert.deepEqual(await start(JSON.stringify({ you: without, gave })), [true, 'system']);
  const lists = { ...you, waiting: 'theme', seen: [1, null] };
  assert.deepEqual(await start(JSON.stringify({ you: lists, gave: [] })), [true, 'dark']);
  await start(whole, '{"values":7,"keywords":{"a":1},"waiting":[],"offer":null}');
  await start(whole, 'damaged');
});
