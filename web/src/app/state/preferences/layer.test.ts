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
const SETTINGS_PRIVATE: SettingsPart[] = ['youPrivate', 'accountPrivate'];

const tick = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

/** What the page's storage holds, for every tab of it. */
class SharedStorage {
  items = new Map<string, string>();

  refuses = false;

  getItem(key: string) {
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    if (this.refuses) throw new Error('full');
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

  /** Why the private ones cannot be read. */
  locked?: SettingsOf['locked'];

  /** It answers an offer that it cannot say yet what the account has. */
  waits = false;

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
        settled: this.known && !(SETTINGS_PRIVATE.includes(part) && this.locked !== undefined),
        state: 'together',
        differs: [],
        careful: SETTINGS_PRIVATE.includes(part) && (!this.known || this.locked !== undefined),
        waiting: false,
        ...(SETTINGS_PRIVATE.includes(part) && this.locked && { locked: this.locked }),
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

  offer(
    part: SettingsPart,
    values: { key: string; value: unknown; chosen: boolean }[]
  ): SettingsOffered {
    if (this.waits) return { outcome: 'waits', differs: [] };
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
    set: (account, { changes, later }) =>
      noted(account, `set ${changes.map(({ key }) => key).join()}${later ? ' later' : ''}`, () =>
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

test('an older version is told that the activity is hidden only once that is known', async () => {
  const device = newDevice();
  const ann = new Backend();
  ann.known = false;
  const { layer, show, settle } = open(device, new Map([[ANN, ann]]));
  layer.accountsAre([ANN]);
  assert.equal(show('activity', ANN), false, 'nobody sees it until it is known');
  assert.deepEqual(device.old.values, {});
  await settle();
  assert.deepEqual(device.old.values, {});
  // There is something, which this device cannot read: it stays hidden, and
  // that is nobody's choice either.
  ann.locked = 'unverified';
  await settle();
  assert.deepEqual([show('activity', ANN), device.old.values], [false, {}]);
  ann.locked = undefined;
  ann.known = true;
  await settle();
  assert.deepEqual([show('activity', ANN), device.old.values], [true, {}]);
  ann.put('activity', false);
  await settle();
  assert.deepEqual([show('activity', ANN), device.old.values.activity], [false, false]);
});

test('an answer that waits is not asked for again until the backend speaks', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const device = newDevice();
    device.old.values = { theme: 'light', messageLayout: 'compact' };
    const ann = new Backend({ theme: 'dark' });
    ann.waits = true;
    const { layer, show } = open(device, new Map([[ANN, ann]]));
    layer.accountsAre([ANN]);
    layer.heard(ANN, ann.says());
    let told = 0;
    layer.subscribe(() => {
      told += 1;
    });
    const offers = () => ann.asked.filter((one) => one === 'offer you').length;
    const wait = async () => {
      // eslint-disable-next-line no-await-in-loop
      for (let turn = 0; turn < 50; turn += 1) await tick();
    };
    await wait();
    assert.deepEqual([offers(), told], [1, 0]);
    // Nothing the user does asks again, either.
    layer.set('monochrome', true);
    await wait();
    assert.equal(offers(), 1);
    // Its next word does, and so does time.
    layer.heard(ANN, ann.says());
    await wait();
    assert.equal(offers(), 2);
    mock.timers.tick(30_000);
    await wait();
    assert.equal(offers(), 3);
    // A word that overtakes the answer counts as the next one.
    layer.heard(ANN, ann.says());
    ann.waits = false;
    layer.heard(ANN, ann.says());
    await wait();
    assert.equal(offers(), 5);
    assert.equal(layer.state && yourSetIn(layer.state).state, 'undecided');
    assert.equal(show('theme'), 'light');
  } finally {
    mock.timers.reset();
  }
});

test('nothing is offered before the backend knows what the account has', async () => {
  const device = newDevice();
  device.old.values = { theme: 'light' };
  const ann = new Backend({ theme: 'dark' });
  const { layer, settle } = open(device, new Map([[ANN, ann]]));
  layer.accountsAre([ANN]);
  const early = ann.says();
  // It knows what the account had, and no sync of this run is in yet.
  early.you.settled = false;
  layer.heard(ANN, early);
  await tick();
  assert.ok(!ann.asked.includes('offer you'));
  await settle();
  assert.ok(ann.asked.includes('offer you'));
});

test('what is hidden while an older version ran is hidden in every account', async () => {
  const device = newDevice();
  const ann = new Backend({ theme: 'dark' });
  const work = new Backend({ 'levels.dm': 'showUnread' });
  const backends = new Map([
    [ANN, ann],
    [WORK, work],
  ]);
  const first = open(device, backends);
  first.layer.accountsAre([ANN, WORK]);
  await first.settle();
  Object.assign(device.old.values, { activity: false, 'levels.dm': 'ignore' });
  const next = open(device, backends);
  // As at a start: before it is known who is signed in.
  next.layer.oldChanged();
  assert.equal(next.show('levels.dm', ANN), 'ignore');
  next.layer.accountsAre([ANN, WORK]);
  assert.deepEqual([next.show('activity', ANN), next.show('activity', WORK)], [false, false]);
  await next.settle();
  assert.deepEqual([ann.values.activity, work.values.activity], [false, false]);
  assert.equal(device.old.values.activity, false);
  // Taken once: shown again here, it stays shown.
  next.layer.set('activity', true, ANN);
  next.layer.set('activity', true, WORK);
  await next.settle();
  next.layer.accountsAre([ANN, WORK]);
  await next.settle();
  assert.deepEqual([next.show('activity', ANN), next.show('activity', WORK)], [true, true]);
});

/** Two pages of one backend: the first one's settings are the account's. */
const secondPage = async (values: Record<string, unknown>) => {
  const device = newDevice();
  Object.assign(device.old.values, values);
  const ann = new Backend({ 'levels.dm': 'ignore', 'keyword:tea': true });
  const page = open(device, new Map([[ANN, ann]]));
  page.layer.accountsAre([ANN]);
  await page.settle();
  const set = () => page.layer.state && yourSetIn(page.layer.state);
  const seen = (tab = page) =>
    (['levels.dm', 'activity', 'keywords'] as const).map((name) => tab.show(name, ANN));
  return { device, ann, page, set, seen, reopen: () => open(device, new Map([[ANN, ann]])) };
};
const OTHERS = { 'levels.dm': 'showUnread', activity: false, keywords: ['comet'] };

test('what an older version hides while nobody can say what the account has stays hidden', async () => {
  const device = newDevice();
  const ann = new Backend({ theme: 'dark', activity: true, encryptedPreviews: true });
  ann.locked = 'unverified';
  // One that signed in while the older version ran, and says nothing yet.
  const work = new Backend({ 'levels.dm': 'showUnread', activity: true, encryptedPreviews: true });
  const first = open(device, new Map([[ANN, ann]]));
  const locked = () => {
    const said = ann.says();
    const accountPrivate = { ...said.accountPrivate, kept: 'unknown' as const, values: {} };
    return { ...said, accountPrivate };
  };
  first.layer.accountsAre([ANN]);
  first.layer.heard(ANN, locked());
  await tick();
  const seen = (tab: typeof first, account: string) =>
    (['activity', 'encryptedPreviews'] as const).map((name) => tab.show(name, account));
  assert.deepEqual(seen(first, ANN), [false, false]);
  assert.notEqual(device.old.values.activity, false, 'nobody chose that');
  device.old.values.activity = false;
  device.old.answered.set(ANN, false).set(WORK, false);
  const next = open(
    device,
    new Map([
      [ANN, ann],
      [WORK, work],
    ])
  );
  next.layer.oldChanged();
  next.layer.accountsAre([ANN, WORK]);
  next.layer.heard(ANN, locked());
  await tick();
  ann.locked = undefined;
  await next.settle();
  [ANN, WORK].forEach((account) => assert.deepEqual(seen(next, account), [false, false], account));
  [ann, work].forEach(({ values }) =>
    assert.deepEqual([values.activity, values.encryptedPreviews], [false, false])
  );
  // Taken once: what is chosen after it stands.
  next.layer.set('activity', true, WORK);
  next.layer.set('encryptedPreviews', true, WORK);
  await next.settle();
  next.layer.oldChanged();
  await next.settle();
  assert.deepEqual(seen(next, WORK), [true, true]);
  assert.equal(device.old.answered.get(WORK), true);
});

test('asking before links again in an older version holds while the account is locked', async () => {
  const device = newDevice();
  const ann = new Backend({ theme: 'dark', askBeforeLinks: false });
  const first = open(device, new Map([[ANN, ann]]));
  first.layer.accountsAre([ANN]);
  await first.settle();
  assert.deepEqual(
    [first.show('askBeforeLinks'), device.old.values.askBeforeLinks],
    [false, false]
  );
  ann.locked = 'unverified';
  device.old.values.askBeforeLinks = true;
  const next = open(device, new Map([[ANN, ann]]));
  next.layer.oldChanged();
  next.layer.accountsAre([ANN]);
  await next.settle();
  assert.equal(next.show('askBeforeLinks'), true);
  ann.locked = undefined;
  await next.settle();
  assert.deepEqual([next.show('askBeforeLinks'), ann.values.askBeforeLinks], [true, undefined]);
});

test('a no this version wrote itself is not taken for an older one', async () => {
  const device = newDevice();
  const ann = new Backend({ encryptedPreviews: false });
  const { layer, show, settle } = open(device, new Map([[ANN, ann]]));
  layer.accountsAre([ANN]);
  await settle();
  assert.equal(device.old.answered.get(ANN), false);
  // What a newer version chose is not written over for it.
  ann.put('encryptedPreviews', 'known');
  await settle();
  layer.oldChanged();
  await settle();
  assert.deepEqual(
    [show('encryptedPreviews', ANN), ann.values.encryptedPreviews],
    [false, 'known']
  );
  ann.put('encryptedPreviews', true);
  await settle();
  layer.oldChanged();
  await settle();
  assert.deepEqual([show('encryptedPreviews', ANN), device.old.answered.get(ANN)], [true, true]);
});

test('a private value of a newer version is on its careful side, and joins nobody silently', async () => {
  const hidden = await secondPage({ activity: false });
  hidden.ann.put('activity', 'contacts');
  await hidden.page.settle();
  assert.equal(hidden.page.show('activity', ANN), false);
  hidden.page.layer.join();
  await hidden.page.settle();
  assert.equal(hidden.page.show('activity', ANN), false);
  assert.equal(hidden.ann.values.activity, 'contacts');
  assert.equal(
    hidden.page.layer.state && shownIn(hidden.page.layer.state, 'activity', ANN).careful,
    true
  );

  // Shown here: that differs, and nothing is hidden or shown without a word.
  const device = newDevice();
  device.old.answered.set(ANN, true);
  const ann = new Backend({ encryptedPreviews: 'known' });
  const { layer, show, settle } = open(device, new Map([[ANN, ann]]));
  layer.accountsAre([ANN]);
  await settle();
  const set = layer.state && yourSetIn(layer.state);
  assert.deepEqual(
    [show('encryptedPreviews', ANN), set?.state, set?.differs, set?.lessCareful],
    [true, 'undecided', ['encryptedPreviews'], []]
  );
});

test('previews in encrypted rooms refused in an older version stay off, and a yes there is none here', async () => {
  const device = newDevice();
  device.old.answered.set(ANN, true).set(WORK, true);
  const [ann, work] = [new Backend(), new Backend()];
  const backends = new Map([
    [ANN, ann],
    [WORK, work],
  ]);
  const first = open(device, backends);
  first.layer.accountsAre([ANN, WORK]);
  await first.settle();
  const shown = (tab: typeof first) =>
    [ANN, WORK].map((account) => tab.show('encryptedPreviews', account));
  assert.deepEqual(shown(first), [true, true]);
  // Its one account at a start is not the followed one.
  device.old.answered.set(WORK, false);
  const next = open(device, backends);
  next.layer.oldChanged();
  next.layer.accountsAre([ANN, WORK]);
  assert.deepEqual(shown(next), [true, false]);
  await next.settle();
  assert.deepEqual([ann.values.encryptedPreviews, work.values.encryptedPreviews], [true, false]);
  assert.deepEqual([device.old.answered.get(ANN), device.old.answered.get(WORK)], [true, false]);
  // Turned on there, it is put right.
  device.old.answered.set(WORK, true);
  next.layer.oldChanged();
  await next.settle();
  assert.deepEqual(shown(next), [true, false]);
  assert.equal(device.old.answered.get(WORK), false);
  // An old tab that is still open refuses them, too.
  device.old.answered.set(ANN, false);
  next.layer.oldChanged();
  await next.settle();
  assert.deepEqual(shown(next), [false, false]);
});

test('a second page with other settings is asked, and goes by its own until then', async () => {
  const { device, ann, page, set, seen } = await secondPage(OTHERS);
  const before = JSON.stringify(ann.values);
  assert.deepEqual(seen(), ['showUnread', false, ['comet']]);
  assert.equal(set()?.state, 'undecided');
  assert.deepEqual([...(set()?.differs ?? [])].sort(), ['activity', 'keywords', 'levels.dm']);
  assert.deepEqual(set()?.lessCareful, ['activity']);
  // What is changed meanwhile stays here, and nothing is asked again.
  page.layer.set('levels.room', 'ignore', ANN);
  page.layer.set('keywords', ['comet', 'moon'], ANN);
  page.layer.set('keywords', ['moon', 'comet'], ANN);
  ann.asked.splice(0);
  await page.settle();
  assert.deepEqual([ann.asked, JSON.stringify(ann.values)], [[], before]);
  assert.equal(device.old.values['levels.dm'], 'showUnread');

  page.layer.join();
  await page.settle();
  assert.deepEqual(seen(), ['ignore', true, ['tea', 'moon', 'comet']]);
  assert.equal(page.show('levels.room', ANN), 'showUnread');
  assert.equal(set()?.state, 'together');
  assert.deepEqual(Object.keys(ann.values).sort(), [
    'keyword:comet',
    'keyword:moon',
    'keyword:tea',
    'levels.dm',
  ]);
  // From now on as any other page of it.
  page.layer.set('levels.dm', 'notifySilent', ANN);
  await page.settle();
  assert.equal(ann.values['levels.dm'], 'notifySilent');
});

test('a second page kept apart leaves the others as they are, also after a start', async () => {
  const { ann, page, seen, reopen } = await secondPage(OTHERS);
  page.layer.keepApart();
  await page.settle();
  assert.ok(!ann.asked.some((one) => /^(choose account|set)/.test(one)), ann.asked.join());
  ann.put('levels.dm', 'notifySilent');
  const next = reopen();
  next.layer.accountsAre([ANN]);
  assert.deepEqual(seen(next), ['showUnread', false, ['comet']]);
  await next.settle();
  assert.deepEqual(seen(next), ['showUnread', false, ['comet']]);
  const set = next.layer.state && yourSetIn(next.layer.state);
  assert.deepEqual([set?.state, set?.lessCareful], ['apart', ['activity']]);
  next.layer.join();
  await next.settle();
  assert.deepEqual(seen(next), ['notifySilent', true, ['tea', 'comet']]);

  // Together again where the account has nothing by then: it gets this one's.
  next.layer.keepApart();
  await next.settle();
  next.layer.set('levels.dm', 'ignore', ANN);
  Object.keys(ann.values).forEach((key) => ann.put(key, null));
  await next.settle();
  assert.deepEqual(ann.values, {});
  next.layer.join();
  await next.settle();
  assert.deepEqual([ann.values['levels.dm'], ann.values['keyword:comet']], ['ignore', true]);

  // One that had nothing of its own keeps what it shows.
  const same = await secondPage({});
  assert.deepEqual([same.seen(), same.set()?.state], [['ignore', true, ['tea']], 'together']);
  same.page.layer.keepApart();
  same.ann.put('levels.dm', 'notifySilent');
  same.ann.put('activity', false);
  await same.page.settle();
  assert.deepEqual([same.seen(), same.set()?.state], [['ignore', true, ['tea']], 'apart']);
  assert.ok(!same.ann.asked.some((one) => one.startsWith('choose account')));
});

test('an answer about one part leaves the other to be compared', async () => {
  const device = newDevice();
  device.old.values = { activity: false, 'levels.dm': 'ignore' };
  const ann = new Backend({ 'levels.dm': 'showUnread', activity: true });
  const answer = ann.offer.bind(ann);
  let opens = false;
  let slow: (() => void) | undefined;
  ann.offer = ((...[part, values]: Parameters<typeof answer>) => {
    if (part !== 'account') return answer(part, values);
    if (!opens) return { outcome: 'waits', differs: [] };
    return new Promise((resolve) => {
      slow = () => resolve(answer(part, values));
    });
  }) as typeof answer;
  const { layer, show, settle } = open(device, new Map([[ANN, ann]]));
  layer.accountsAre([ANN]);
  layer.heard(ANN, ann.says());
  await tick();
  await tick();
  const own = () => layer.state?.kept.get(ANN)?.own;
  assert.deepEqual(own(), { account: 'starting', accountPrivate: 'undecided' });
  // Asked again about the one, and meanwhile the other cannot be read any more.
  opens = true;
  const said = ann.says();
  const shut = { ...said.accountPrivate, kept: 'unknown' as const, settled: false, values: {} };
  layer.heard(ANN, { ...said, accountPrivate: shut });
  await tick();
  layer.join();
  await tick();
  assert.deepEqual(own(), { account: 'starting', accountPrivate: 'starting' });
  slow?.();
  await tick();
  // The other was not part of that answer: it was compared after it.
  assert.deepEqual(own(), { account: 'undecided', accountPrivate: 'undecided' });
  assert.equal(show('activity', ANN), false);
  await settle();
  const set = layer.state && yourSetIn(layer.state);
  assert.deepEqual([set?.state, set?.lessCareful], ['undecided', ['activity']]);
  assert.equal(show('activity', ANN), false);
});

test('one account that could not be joined with the others is not left apart unsaid', async () => {
  const device = newDevice();
  device.old.values = { 'levels.dm': 'ignore', theme: 'light', activity: false };
  const ann = new Backend({ theme: 'dark', 'levels.dm': 'showUnread' });
  const work = new Backend({ 'levels.dm': 'showUnread', activity: true });
  const both = new Map([
    [ANN, ann],
    [WORK, work],
  ]);
  const one = open(device, both);
  one.layer.accountsAre([ANN, WORK]);
  await one.settle();
  one.layer.keepApart();
  await one.settle();
  const next = open(device, new Map([[ANN, ann]]));
  next.layer.accountsAre([ANN, WORK]);
  await next.settle();
  next.layer.join();
  await next.settle();
  assert.equal(next.show('levels.dm', ANN), 'showUnread');
  const later = open(device, both);
  later.layer.accountsAre([ANN, WORK]);
  await later.settle();
  const set = () => later.layer.state && yourSetIn(later.layer.state);
  assert.deepEqual([set()?.state, set()?.lessCareful], ['undecided', ['activity']]);
  assert.deepEqual(
    [later.show('levels.dm', WORK), later.show('activity', WORK)],
    ['ignore', false]
  );
  // Kept apart for that one alone, it is said, too.
  later.layer.keepApart();
  const { state } = later.layer;
  assert.ok(state);
  const together = { ...state.you, halves: one.layer.state?.you.halves ?? state.you.halves };
  together.halves = {
    you: { state: 'together' },
    youPrivate: { state: 'together' },
  } as typeof together.halves;
  assert.equal(yourSetIn({ ...state, you: together }).state, 'apart');
});

test('keywords a page brings to several accounts are not written to all at once', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const device = newDevice();
  device.old.values = { keywords: ['tea'] };
  const [ann, work] = [
    new Backend({ 'keyword:milk': true }),
    new Backend({ 'keyword:milk': true }),
  ];
  const both = new Map([
    [ANN, ann],
    [WORK, work],
  ]);
  const { layer, settle } = open(device, both);
  layer.accountsAre([ANN, WORK]);
  await settle();
  [ann, work].forEach((backend) => backend.asked.splice(0));
  work.fails = true;
  layer.join();
  await tick();
  assert.deepEqual([ann.asked, work.asked], [['set keyword:tea'], ['set keyword:tea later']]);
  assert.equal(work.values['keyword:tea'], undefined);
  // The app is closed before the other one had it.
  work.fails = false;
  const next = open(device, both);
  next.layer.accountsAre([ANN, WORK]);
  next.layer.heard(WORK, work.says());
  // A change of the user's own goes first, and does not wait.
  next.layer.set('levels.dm', 'ignore', WORK);
  await next.settle();
  assert.deepEqual(work.asked.slice(1), ['set keyword:tea later', 'set levels.dm']);
  assert.deepEqual(Object.keys(work.values).sort(), ['keyword:milk', 'keyword:tea', 'levels.dm']);
  assert.deepEqual(next.show('keywords', WORK), ['milk', 'tea']);
  mock.timers.reset();
});

test('a second page is not asked where the same was chosen, before or since', async () => {
  const mine = { 'levels.dm': 'ignore', keywords: ['tea'] };
  const same = await secondPage(mine);
  assert.equal(same.set()?.state, 'together');
  const other = await secondPage({ ...mine, keywords: ['tea', 'moon'] });
  assert.equal(other.set()?.state, 'undecided');
  other.ann.put('keyword:moon', true);
  await other.page.settle();
  assert.equal(other.set()?.state, 'together');
  other.ann.put('levels.dm', 'notifySilent');
  await other.page.settle();
  assert.equal(other.page.show('levels.dm', ANN), 'notifySilent');
});

test('what a second page brings before the first sync is compared after it', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const device = newDevice();
    Object.assign(device.old.values, OTHERS);
    const ann = new Backend({ 'levels.dm': 'ignore' });
    ann.waits = true;
    const { layer, show } = open(device, new Map([[ANN, ann]]));
    layer.accountsAre([ANN]);
    layer.heard(ANN, ann.says());
    const wait = async () => {
      // eslint-disable-next-line no-await-in-loop
      for (let turn = 0; turn < 50; turn += 1) await tick();
    };
    const offers = () => ann.asked.filter((one) => one === 'offer account').length;
    await wait();
    assert.equal(offers(), 1);
    layer.set('levels.dm', 'notifySilent', ANN);
    await wait();
    assert.deepEqual([offers(), show('levels.dm', ANN)], [1, 'notifySilent']);
    ann.waits = false;
    layer.heard(ANN, ann.says());
    await wait();
    assert.deepEqual([offers(), show('levels.dm', ANN)], [2, 'notifySilent']);
    assert.equal(layer.state && yourSetIn(layer.state).state, 'undecided');
    assert.equal(ann.values['levels.dm'], 'ignore');
  } finally {
    mock.timers.reset();
  }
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
  device.storage.refuses = true;
  layer.set('theme', 'dark');
  layer.set('monochrome', true);
  assert.deepEqual([show('theme'), show('monochrome')], ['dark', true]);
  await settle();
  assert.deepEqual(ann.values, { theme: 'dark', monochrome: true });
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
