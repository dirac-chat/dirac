import test from 'node:test';
import assert from 'node:assert/strict';
import type { DiracRoomNotificationsContent } from '../../types/matrix/accountData';
import type { AccountDataSource } from './accountDataMirror';
import type { RoomNotificationOverride } from '../notifications/types';
import type { PushRule } from './roomNotificationSync';

// Same stubs as `accountDataMirror.test.ts`: the module tree reaches
// `state/settings.ts`, which reads `localStorage` and samples the user agent at
// import time, so both have to exist before the dynamic imports below.
const storage = new Map<string, string>();
const globals = globalThis as unknown as Record<string, unknown>;
globals.localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value);
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
};
globals.window = {
  navigator: { userAgent: 'node' },
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
};

const loadSync = () => import('./roomNotificationSync');
const loadMirror = () => import('./accountDataMirror');
const loadOverrides = () => import('./roomNotificationOverrides');

const USER_ID = '@alice:test';
const MARKER_KEY = `roomNotificationsSyncJoined${USER_ID}`;
const WAITING_KEY = `roomNotificationsSyncWaiting${USER_ID}`;
const OVERRIDES_KEY = `roomNotificationOverrides${USER_ID}`;
const PUSH_RULES = 'm.push_rules';
const DIRAC = 'chat.dirac.room_notifications';
const SYNCING = 'SYNCING';

type Listener = (...args: any[]) => void;

const muteRule = (roomId: string, actions: unknown[] = []): PushRule =>
  ({
    rule_id: roomId,
    default: false,
    enabled: true,
    actions,
    conditions: [{ kind: 'event_match', key: 'room_id', pattern: roomId }],
  } as unknown as PushRule);

/** Mute-shaped actions, but the condition matches something other than the room. */
const notARoomMuteRule = (roomId: string): PushRule =>
  ({
    rule_id: roomId,
    default: false,
    enabled: true,
    actions: [],
    conditions: [{ kind: 'event_match', key: 'content.msgtype', pattern: 'm.notice' }],
  } as unknown as PushRule);

/**
 * The account as the backend's streams show it, plus the mute command. The
 * two remote sources behave differently on purpose: `setAccountData` echoes
 * straight back (as the real one does, since it awaits the echo), while
 * `setRoomMuted` does not — its echo is an `m.push_rules` account data update
 * that arrives later, and `echoPushRules()` is what drives it.
 */
class FakeClient {
  private listeners = new Map<string, Listener[]>();

  accountData = new Map<string, any>();

  /** The account's rules as the server holds them, echoed on demand. */
  overrideRules: PushRule[] = [];

  syncState: string | null = SYNCING;

  setAccountDataCalls: Array<{ type: string; content: any }> = [];

  pushRuleCalls: Array<{ op: 'add' | 'delete'; roomId: string }> = [];

  failSetAccountData = false;

  failPushRuleFor = new Set<string>();

  echoOnSet = true;

  on(event: string, listener: Listener) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  removeListener(event: string, listener: Listener) {
    this.listeners.set(
      event,
      (this.listeners.get(event) ?? []).filter((item) => item !== listener)
    );
    return this;
  }

  getSyncState() {
    return this.syncState;
  }

  getAccountData(type: string) {
    const content = this.accountData.get(type);
    if (content === undefined) return undefined;
    return { getType: () => type, getContent: () => content };
  }

  setAccountData(type: string, content: any) {
    if (this.failSetAccountData) return Promise.reject(new Error('offline'));
    this.setAccountDataCalls.push({ type, content });
    if (this.echoOnSet) this.accountData.set(type, content);
    return Promise.resolve({});
  }

  /** `notifications.muteRoom`: the backend writes or deletes the mute rule. */
  setRoomMuted = (roomId: string, muted: boolean): Promise<void> => {
    this.pushRuleCalls.push({ op: muted ? 'add' : 'delete', roomId });
    if (this.failPushRuleFor.has(roomId)) return Promise.reject(new Error('offline'));
    this.overrideRules = this.overrideRules.filter((rule) => rule.rule_id !== roomId);
    if (muted) this.overrideRules.push(muteRule(roomId));
    return Promise.resolve();
  };

  /** Seed the rules on both sides without emitting anything. */
  seedRules(rules: PushRule[]) {
    this.overrideRules = rules;
    this.accountData.set(PUSH_RULES, { global: { override: rules } });
  }

  /** The delayed echo of our own rule writes, or a rule change from Element. */
  echoPushRules() {
    this.emitAccountData(PUSH_RULES, { global: { override: this.overrideRules } });
  }

  emitAccountData(type: string, content: any) {
    this.accountData.set(type, content);
    (this.listeners.get('accountData') ?? []).forEach((listener) =>
      listener({ getType: () => type, getContent: () => content })
    );
  }

  /** What `backendAccountDataSource` makes of the streams. */
  asSource(): AccountDataSource {
    return {
      get: (type) => this.accountData.get(type),
      set: async (type, content) => {
        await this.setAccountData(type, content);
      },
      ready: () => this.syncState === SYNCING,
      subscribe: (listener) => {
        const onAccountData: Listener = (event) => listener(event.getType());
        this.on('accountData', onAccountData);
        return () => {
          this.removeListener('accountData', onAccountData);
        };
      },
    };
  }
}

test('fromContent drops unknown levels and non-object rooms', async () => {
  const { fromContent } = await loadSync();

  const content = {
    rooms: {
      '!a:test': { regular: 'ignore', suppress_at_room: true },
      '!b:test': { regular: 'nonsense', special: 'show_ping' },
      '!c:test': 'not an object',
      '!d:test': { regular: 'from_a_newer_client' },
      '!e:test': { suppress_at_room: false },
    },
  } as unknown as DiracRoomNotificationsContent;

  assert.deepEqual(fromContent(content, []), {
    '!a:test': { regularMessages: 'ignore', suppressAtRoom: true },
    // The unknown regular level degrades to Default; the valid one survives.
    '!b:test': { specialMessages: 'show_ping' },
  });
});

test('fromContent keeps a mute-only room, from the rule set alone', async () => {
  const { fromContent } = await loadSync();

  assert.deepEqual(fromContent(undefined, ['!m:test']), { '!m:test': { muted: true } });
  assert.deepEqual(
    fromContent({ rooms: { '!a:test': { regular: 'ignore' } } }, ['!a:test', '!m:test']),
    {
      '!a:test': { regularMessages: 'ignore', muted: true },
      '!m:test': { muted: true },
    }
  );
});

test('toContent preserves unknown top-level fields and omits empty rooms', async () => {
  const { toContent } = await loadSync();

  // Untyped so the excess `version` reaches the function the way a newer
  // client's event would.
  const remote = { version: 2, rooms: { '!gone:test': { regular: 'ignore' } } };

  assert.deepEqual(
    toContent(
      {
        '!a:test': { regularMessages: 'ignore', suppressAtRoom: true },
        // Mute travels as the push rule, so this room carries nothing.
        '!b:test': { muted: true },
        '!c:test': { suppressAtRoom: false },
        '!d:test': { specialMessages: 'disable', muted: true },
      },
      remote as DiracRoomNotificationsContent
    ),
    {
      version: 2,
      rooms: {
        '!a:test': { regular: 'ignore', suppress_at_room: true },
        '!d:test': { special: 'disable' },
      },
    }
  );
});

test('readRemote: a mute rule alone is account state, not "never seeded"', async () => {
  const { readRemoteOverrides } = await loadSync();
  const client = new FakeClient();
  client.seedRules([muteRule('!m:test')]);

  assert.deepEqual(readRemoteOverrides(client.asSource()), { '!m:test': { muted: true } });
});

test('readRemote: no dirac event and no mute rule means never seeded', async () => {
  const { readRemoteOverrides } = await loadSync();
  const client = new FakeClient();
  client.seedRules([]);

  assert.equal(readRemoteOverrides(client.asSource()), undefined);
});

test('readRemote: once joined, neither source is an empty account, not an absent one', async () => {
  const { readRemoteOverrides } = await loadSync();
  const client = new FakeClient();
  client.seedRules([]);

  // What an Element unmute of the account's last (and only) mute leaves behind.
  // Read as "never seeded" the stale mute would stick and be re-pushed.
  assert.deepEqual(readRemoteOverrides(client.asSource(), true), {});
});

test('readRemote: a deprecated dont_notify rule still counts as a mute', async () => {
  const { readRemoteOverrides } = await loadSync();
  const client = new FakeClient();
  client.seedRules([muteRule('!m:test', ['dont_notify'])]);

  assert.deepEqual(readRemoteOverrides(client.asSource()), { '!m:test': { muted: true } });
});

test('readRemote: non-mute override rules are ignored, room-keyed or not', async () => {
  const { readRemoteOverrides } = await loadSync();
  const client = new FakeClient();
  client.seedRules([
    // Element's "all messages" written into the override kind: notifies, so
    // not a mute.
    muteRule('!loud:test', ['notify']),
    // A server default that IS mute-shaped but is not a room's mute.
    {
      rule_id: '.m.rule.suppress_notices',
      default: true,
      enabled: true,
      actions: ['dont_notify'],
      conditions: [{ kind: 'event_match', key: 'content.msgtype', pattern: 'm.notice' }],
    } as unknown as PushRule,
    // Room-keyed and silent, but it matches on a msgtype rather than on the
    // room: a hand-written rule that happens to be named after a room, not
    // that room's mute. Adopting it would mute a room nobody muted.
    notARoomMuteRule('!notice:test'),
  ]);

  assert.equal(readRemoteOverrides(client.asSource()), undefined);
});

test('isMutedRule: one definition of a whole-room mute', async () => {
  const { isMutedRule } = await loadSync();
  const room = '!m:test';
  const condition = { kind: 'event_match', key: 'room_id', pattern: room };
  const rule = (fields: Record<string, unknown>) =>
    ({ rule_id: room, enabled: true, actions: [], conditions: [condition], ...fields } as PushRule);
  // The same table as the backend's `only_the_standard_mute_of_the_room_is_a_mute`.
  assert.equal(isMutedRule(rule({})), true);
  assert.equal(isMutedRule(rule({ actions: ['dont_notify'] })), true);
  assert.equal(isMutedRule(rule({ actions: undefined })), true);
  assert.equal(isMutedRule(rule({ actions: [{ set_tweak: 'sound', value: 'x' }] })), true);
  assert.equal(isMutedRule(rule({ actions: ['notify'] })), false);
  assert.equal(isMutedRule(rule({ actions: ['dont_notify', 'notify'] })), false);
  assert.equal(isMutedRule(rule({ enabled: false })), false);
  assert.equal(
    isMutedRule(
      rule({ conditions: [condition, { kind: 'event_match', key: 'sender', pattern: '@a:test' }] })
    ),
    false
  );
  assert.equal(
    isMutedRule(
      rule({ conditions: [{ kind: 'event_match', key: 'content.msgtype', pattern: 'm.notice' }] })
    ),
    false
  );
  assert.equal(isMutedRule(rule({ rule_id: '!other:test' })), false);
});

test('readRemote composes the dirac event with the mute rules', async () => {
  const { readRemoteOverrides } = await loadSync();
  const client = new FakeClient();
  client.seedRules([muteRule('!m:test')]);
  client.accountData.set(DIRAC, { rooms: { '!a:test': { regular: 'show_unread' } } });

  assert.deepEqual(readRemoteOverrides(client.asSource()), {
    '!a:test': { regularMessages: 'show_unread' },
    '!m:test': { muted: true },
  });
});

test('pushRemote asks only for the rooms whose mute state differs', async () => {
  const { pushRemoteOverrides } = await loadSync();
  const client = new FakeClient();
  client.seedRules([muteRule('!a:test'), muteRule('!c:test')]);
  client.accountData.set(DIRAC, { rooms: {} });

  await pushRemoteOverrides(
    client.asSource(),
    client.setRoomMuted,
    { '!a:test': { muted: true }, '!b:test': { regularMessages: 'ignore' } },
    { '!a:test': { muted: true }, '!c:test': { muted: true } }
  );

  // `!a` agrees on both sides, so it is left alone; only `!c` is unmuted.
  assert.deepEqual(client.pushRuleCalls, [{ op: 'delete', roomId: '!c:test' }]);
  assert.deepEqual(client.setAccountDataCalls, [
    { type: DIRAC, content: { rooms: { '!b:test': { regular: 'ignore' } } } },
  ]);
});

test('pushRemote never deletes a rule that is not mute-shaped', async () => {
  const { pushRemoteOverrides } = await loadSync();
  const client = new FakeClient();
  // Same ID, but it notifies: someone else's rule, not this room's mute.
  client.seedRules([muteRule('!c:test', ['notify'])]);

  await pushRemoteOverrides(
    client.asSource(),
    client.setRoomMuted,
    {},
    { '!c:test': { muted: true } }
  );

  assert.deepEqual(client.pushRuleCalls, []);
});

test('pushRemote never deletes a silent rule that matches something else', async () => {
  const { pushRemoteOverrides } = await loadSync();
  const client = new FakeClient();
  client.seedRules([notARoomMuteRule('!c:test')]);

  await pushRemoteOverrides(
    client.asSource(),
    client.setRoomMuted,
    {},
    { '!c:test': { muted: true } }
  );

  assert.deepEqual(client.pushRuleCalls, []);
});

test('pushRemote attempts the rule diff even when the account data write fails', async () => {
  const { pushRemoteOverrides } = await loadSync();
  const client = new FakeClient();
  client.seedRules([]);
  client.failSetAccountData = true;

  await assert.rejects(() =>
    pushRemoteOverrides(
      client.asSource(),
      client.setRoomMuted,
      { '!a:test': { muted: true }, '!b:test': { regularMessages: 'ignore' } },
      {}
    )
  );

  // The two halves of the diff are independent: the mute still landed.
  assert.deepEqual(
    client.pushRuleCalls.map((call) => `${call.op}:${call.roomId}`),
    ['add:!a:test']
  );
});

test('pushRemote attempts every rule request and rejects if any failed', async () => {
  const { pushRemoteOverrides } = await loadSync();
  const client = new FakeClient();
  client.seedRules([]);
  client.failPushRuleFor.add('!a:test');

  await assert.rejects(() =>
    pushRemoteOverrides(
      client.asSource(),
      client.setRoomMuted,
      { '!a:test': { muted: true }, '!b:test': { muted: true } },
      {}
    )
  );

  assert.deepEqual(
    client.pushRuleCalls.map((call) => `${call.op}:${call.roomId}`),
    ['add:!a:test', 'add:!b:test']
  );
  // The one that worked stuck; the diff for the other is retried next push.
  assert.deepEqual(
    client.overrideRules.map((rule) => rule.rule_id),
    ['!b:test']
  );
});

test('pushRemote skips the account data write when only mute differs', async () => {
  const { pushRemoteOverrides } = await loadSync();
  const client = new FakeClient();
  client.seedRules([]);
  client.accountData.set(DIRAC, { rooms: { '!a:test': { regular: 'ignore' } } });

  await pushRemoteOverrides(
    client.asSource(),
    client.setRoomMuted,
    { '!a:test': { regularMessages: 'ignore', muted: true } },
    { '!a:test': { regularMessages: 'ignore' } }
  );

  assert.deepEqual(client.setAccountDataCalls, []);
  assert.deepEqual(client.pushRuleCalls, [{ op: 'add', roomId: '!a:test' }]);
});

const setupMirror = async (options: {
  local?: Record<string, unknown>;
  rules?: PushRule[];
  dirac?: DiracRoomNotificationsContent;
  joined?: boolean;
  syncEnabled?: boolean;
  /** What an earlier run left on the device; the storage is empty without it. */
  stored?: Array<[string, string]>;
  /** Whether the homeserver takes writes. */
  reachable?: boolean;
}) => {
  storage.clear();
  options.stored?.forEach(([key, value]) => storage.set(key, value));
  const { AccountDataMirror } = await loadMirror();
  const { makeRoomNotificationOverridesAtom } = await loadOverrides();
  const { makeRoomNotificationMirrorConfig } = await loadSync();
  const { createStore } = await import('jotai');

  if (options.local) storage.set(OVERRIDES_KEY, JSON.stringify(options.local));
  if (options.joined) storage.set(MARKER_KEY, 'true');

  const client = new FakeClient();
  client.seedRules(options.rules ?? []);
  if (options.dirac) client.accountData.set(DIRAC, options.dirac);
  if (options.reachable === false) {
    client.failSetAccountData = true;
    client.setRoomMuted = () => Promise.reject(new Error('offline'));
  }

  const store = createStore();
  const overridesAtom = makeRoomNotificationOverridesAtom(USER_ID);
  const switchCalls: boolean[] = [];

  const mirror = new AccountDataMirror(
    client.asSource(),
    makeRoomNotificationMirrorConfig({
      setRoomMuted: client.setRoomMuted,
      userId: USER_ID,
      store,
      overridesAtom,
      setSyncEnabled: (enabled) => switchCalls.push(enabled),
    }),
    { syncEnabled: options.syncEnabled ?? true }
  );

  return {
    mirror,
    client,
    switchCalls,
    read: () => store.get(overridesAtom),
    set: (roomId: string, override: RoomNotificationOverride) =>
      store.set(overridesAtom, { type: 'UPDATE', roomId, updater: () => override }),
    joined: () => storage.get(MARKER_KEY) !== undefined,
  };
};

const spoiledInOtherTab: Record<string, () => [string | null, string | null]> = {
  removed: () => {
    storage.delete(OVERRIDES_KEY);
    return [OVERRIDES_KEY, null];
  },
  'cleared with the whole storage': () => {
    storage.clear();
    return [null, null];
  },
  ...Object.fromEntries(
    ['5', '[]', '{"!a:test"'].map((text) => [
      `replaced by ${text}`,
      () => {
        storage.set(OVERRIDES_KEY, text);
        return [OVERRIDES_KEY, text];
      },
    ])
  ),
};
Object.entries(spoiledInOtherTab).forEach(([what, spoil]) => {
  test(`settings ${what} in another tab neither unmute nor reset a room`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const listeners = new Set<(event: { key: string | null; newValue: string | null }) => void>();
    const page = globals.window as { addEventListener: unknown };
    const { addEventListener } = page;
    page.addEventListener = (type: string, listener: () => void) => {
      if (type === 'storage') listeners.add(listener);
    };
    t.after(() => Object.assign(page, { addEventListener }));

    const local = { '!a:test': { muted: true }, '!b:test': { regularMessages: 'ignore' } };
    const { mirror, client, read } = await setupMirror({
      local,
      rules: [muteRule('!a:test')],
      dirac: { rooms: { '!b:test': { regular: 'ignore' } } },
      joined: true,
    });
    t.after(() => mirror.dispose());

    const [key, newValue] = spoil();
    listeners.forEach((listener) => listener({ key, newValue }));
    t.mock.timers.tick(5000);
    // The requests of a push go out one after another.
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    assert.deepEqual(client.setAccountDataCalls, []);
    assert.deepEqual(client.pushRuleCalls, []);
    assert.deepEqual(read(), local);
  });
});

test("join('local') writes the dirac slice and the mute rules", async () => {
  const { mirror, client, switchCalls, read, joined } = await setupMirror({
    local: { '!a:test': { muted: true }, '!b:test': { regularMessages: 'ignore' } },
    dirac: { rooms: { '!z:test': { regular: 'notify_loud' } } },
    syncEnabled: false,
  });
  assert.equal(mirror.status, 'off');

  await mirror.join('local');

  assert.deepEqual(read(), {
    '!a:test': { muted: true },
    '!b:test': { regularMessages: 'ignore' },
  });
  assert.deepEqual(client.setAccountDataCalls[0], {
    type: DIRAC,
    content: { rooms: { '!b:test': { regular: 'ignore' } } },
  });
  // The rule write does not echo, so the reconcile behind the switch flip can
  // repeat it; what must never happen is a request for another room.
  assert.equal(
    client.pushRuleCalls.every((call) => call.op === 'add' && call.roomId === '!a:test'),
    true
  );
  assert.equal(client.pushRuleCalls.length > 0, true);
  assert.equal(joined(), true);
  assert.deepEqual(switchCalls, [true]);
  assert.equal(mirror.status, 'synced');

  // And when the rules finally echo back, nothing moves.
  const calls = client.pushRuleCalls.length;
  client.echoPushRules();
  assert.deepEqual(read(), {
    '!a:test': { muted: true },
    '!b:test': { regularMessages: 'ignore' },
  });
  assert.equal(client.pushRuleCalls.length, calls);
});

test('a mute made in Element is adopted through m.push_rules', async () => {
  const { mirror, client, read } = await setupMirror({ joined: true });
  assert.equal(mirror.status, 'synced');

  client.overrideRules = [muteRule('!a:test')];
  client.echoPushRules();

  assert.deepEqual(read(), { '!a:test': { muted: true } });
  assert.deepEqual(client.setAccountDataCalls, []);
  assert.deepEqual(client.pushRuleCalls, []);

  // Unmuting from Element deletes the rule; adoption clears the flag.
  client.overrideRules = [];
  client.echoPushRules();
  assert.deepEqual(read(), {});
});

test('with sync off an Element mute is ignored and a local mute writes no rule', async () => {
  const { mirror, client, read } = await setupMirror({
    local: { '!b:test': { muted: true } },
    joined: true,
    syncEnabled: false,
  });
  assert.equal(mirror.status, 'off');

  client.overrideRules = [muteRule('!a:test')];
  client.echoPushRules();

  assert.deepEqual(read(), { '!b:test': { muted: true } });
  assert.deepEqual(client.setAccountDataCalls, []);
  assert.deepEqual(client.pushRuleCalls, []);
});

test('an account with only an Element mute is adopted, never seeded over', async () => {
  const { mirror, client, read, joined } = await setupMirror({
    local: {},
    rules: [muteRule('!a:test')],
  });

  assert.equal(mirror.status, 'synced');
  assert.deepEqual(read(), { '!a:test': { muted: true } });
  assert.equal(joined(), true);
  assert.deepEqual(client.setAccountDataCalls, []);
  assert.deepEqual(client.pushRuleCalls, []);
});

test("join('remote') on an account that was never seeded keeps and pushes local", async () => {
  // Switch off, never joined, local customized, account with neither source.
  // "Nothing to lose" skips the prompt and `join('remote')` runs — which must
  // seed the account from this device, not wipe the device once the joined
  // reader starts reporting "neither source" as an empty account.
  const { mirror, client, read, joined } = await setupMirror({
    local: { '!a:test': { muted: true }, '!b:test': { regularMessages: 'ignore' } },
    syncEnabled: false,
  });
  assert.equal(mirror.needsJoinPrompt(), false);

  await mirror.join('remote');

  assert.deepEqual(read(), {
    '!a:test': { muted: true },
    '!b:test': { regularMessages: 'ignore' },
  });
  assert.equal(joined(), true);
  assert.deepEqual(client.setAccountDataCalls[0], {
    type: DIRAC,
    content: { rooms: { '!b:test': { regular: 'ignore' } } },
  });
  // The rule diff runs after the awaited account-data write, behind the
  // fire-and-forget push the reconcile issued.
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.equal(
    client.pushRuleCalls.some((call) => call.op === 'add' && call.roomId === '!a:test'),
    true
  );
});

const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

test('mergeOverrides makes the controls changed here to what the account has', async () => {
  const { mergeOverrides } = await loadSync();

  assert.deepEqual(
    mergeOverrides(
      {
        '!level:test': { regularMessages: 'ignore', suppressAtRoom: true },
        '!unmuted:test': { muted: true, specialMessages: 'disable' },
        '!same:test': { regularMessages: 'ignore' },
        '!gone:test': { regularMessages: 'ignore' },
      },
      {
        // Its regular level changed, its @room switch went back to the default.
        '!level:test': { regularMessages: 'show_unread' },
        '!unmuted:test': { specialMessages: 'disable' },
        '!same:test': { regularMessages: 'ignore' },
        '!gone:test': { regularMessages: 'ignore' },
        '!new:test': { muted: true },
      },
      {
        // Changed by other devices: a control of a room changed here too, a
        // room only they changed, one they set back and one they added.
        '!level:test': {
          regularMessages: 'ignore',
          suppressAtRoom: true,
          specialMessages: 'show_ping',
        },
        '!unmuted:test': { muted: true, specialMessages: 'show_ping' },
        '!same:test': { regularMessages: 'notify_loud' },
        '!theirs:test': { suppressAtRoom: true },
      }
    ),
    {
      '!level:test': { regularMessages: 'show_unread', specialMessages: 'show_ping' },
      '!unmuted:test': { specialMessages: 'show_ping' },
      '!same:test': { regularMessages: 'notify_loud' },
      '!theirs:test': { suppressAtRoom: true },
      '!new:test': { muted: true },
    }
  );
});

test('levels and mutes changed without a connection are sent at the next start', async () => {
  const before = { rooms: { '!a:test': { regular: 'ignore' } } } as DiracRoomNotificationsContent;
  const first = await setupMirror({
    local: { '!a:test': { regularMessages: 'ignore' }, '!was:test': { muted: true } },
    rules: [muteRule('!was:test')],
    dirac: before,
    joined: true,
    reachable: false,
  });
  first.set('!b:test', { specialMessages: 'show_ping' });
  first.set('!now:test', { muted: true });
  first.set('!was:test', {});
  await settle();
  first.mirror.dispose();
  const kept = first.read();

  // Another device set `!c:test` meanwhile.
  const { client, read } = await setupMirror({
    rules: [muteRule('!was:test')],
    dirac: {
      rooms: { ...before.rooms, '!c:test': { suppress_at_room: true } },
    } as DiracRoomNotificationsContent,
    stored: [...storage],
  });
  await settle();

  assert.deepEqual(read(), { ...kept, '!c:test': { suppressAtRoom: true } });
  assert.deepEqual(read(), {
    '!a:test': { regularMessages: 'ignore' },
    '!b:test': { specialMessages: 'show_ping' },
    '!c:test': { suppressAtRoom: true },
    '!now:test': { muted: true },
  });
  assert.deepEqual(client.setAccountDataCalls, [
    {
      type: DIRAC,
      content: {
        rooms: {
          '!a:test': { regular: 'ignore' },
          '!b:test': { special: 'show_ping' },
          '!c:test': { suppress_at_room: true },
        },
      },
    },
  ]);
  assert.deepEqual(client.pushRuleCalls, [
    { op: 'add', roomId: '!now:test' },
    { op: 'delete', roomId: '!was:test' },
  ]);
  assert.equal(storage.has(WAITING_KEY), false);
});

test('a first mute made without a connection, on an account with nothing, is sent at the next start', async () => {
  const first = await setupMirror({ joined: true, reachable: false });
  first.set('!a:test', { muted: true });
  await settle();
  first.mirror.dispose();

  const { client, read } = await setupMirror({ stored: [...storage] });
  await settle();

  assert.deepEqual(read(), { '!a:test': { muted: true } });
  assert.deepEqual(client.pushRuleCalls, [{ op: 'add', roomId: '!a:test' }]);
  assert.equal(storage.has(WAITING_KEY), false);
});
