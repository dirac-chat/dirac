// The whole client on the mock backend: one account in a room with a few
// members, at the address the page is opened with. The suites that use it
// (message-html, message-markdown, slash-commands) only see what is on
// screen and what reaches the backend, so nothing here names a part of the
// app but its router and what the router needs around it.
import { namesShared } from './support/namesShared';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router-dom';
import { Provider as JotaiProvider, getDefaultStore } from 'jotai';
import {
  OverlayContainerProvider,
  PopOutContainerProvider,
  TooltipContainerProvider,
  configClass,
  varsClass,
} from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import { createRouter } from '../src/app/pages/Router';
import { DesktopExternalLinkManager } from '../src/app/components/DesktopExternalLinkManager';
import { ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { useCompositionEndTracking } from '../src/app/hooks/useComposingCheck';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import type { ClientConfig } from '../src/app/hooks/useClientConfig';
import type { CommandName } from '../src/backend/client';
import type {
  BackendError,
  JsonValue,
  Member,
  RoomStateEvent,
  SuggestKind,
  UserRef,
} from '../src/backend/protocol.gen';
import {
  MockBackend,
  MockBackendProvider,
  backendError,
  deferred,
  exposeMockBackend,
  type Deferred,
} from './support/mockBackend';
import { eventItem, member, roomDetails, roomSummary } from './support/fixtures';

const HERE = '!here:example.org';
const ME = '@me:example.org';

// Set before the app reads it: no first-start question covers the room.
const chosen = new URLSearchParams(window.location.search).get('settings');
localStorage.setItem(
  'settings',
  JSON.stringify({ mediaAutoLoadDecided: true, ...(chosen ? JSON.parse(chosen) : {}) })
);

const backend = new MockBackend({ account: ME, displayName: 'Me' });

const here = roomSummary({ roomId: HERE, name: 'Harbor' });
const elsewhere = roomSummary({
  roomId: '!elsewhere:example.org',
  name: 'Lighthouse',
  canonicalAlias: '#lighthouse:example.org',
});
const rooms = backend.keyed('rooms', {}, [here, elsewhere]);
backend.keyed('spaces', {}, []);
const levels = { users: { [ME]: 100 } as Record<string, number>, users_default: 0 };
const details = backend.value(
  'room',
  { roomId: HERE },
  roomDetails(here, { powerLevels: levels, ownPowerLevel: 100 })
);
backend.value('room', { roomId: elsewhere.roomId }, roomDetails(elsewhere));
const people = [
  member({ userId: ME, displayName: 'Me', powerLevel: 100 }),
  member({ userId: '@alice:example.org', displayName: 'Alice' }),
  member({ userId: '@bob:example.org', displayName: 'Bob' }),
  member({ userId: '@carol:other.example', displayName: 'Carol' }),
];
const members = backend.keyed('members', { roomId: HERE }, people);
backend.keyed('members', { roomId: elsewhere.roomId }, people);
const timeline = backend.list(
  'timeline',
  { roomId: HERE, focus: { t: 'live' }, showHidden: false },
  []
);

backend.list('timeline', { roomId: elsewhere.roomId, focus: { t: 'live' }, showHidden: false }, []);

// What the rest of the client asks for, with nothing in it.
backend.value(
  'session',
  {},
  {
    userId: ME,
    deviceId: 'MOCKDEVICE',
    homeserver: 'https://matrix.example.org',
    sync: 'running',
    refused: false,
    roomListLoaded: true,
    roomCount: 2,
    recovery: 'enabled',
    verified: true,
    verificationError: false,
    verificationChecking: false,
    identityReplaced: false,
    identityDamaged: false,
    identityMissing: false,
  }
);
backend.value('inView', {}, true);
backend.value(
  'keyBackup',
  {},
  {
    state: 'enabled',
    waiting: 0,
    uploadFailed: false,
    restored: true,
    recovering: false,
    restoreFailed: false,
  }
);
backend.value('devices', {}, { devices: [], status: 'ready' });
backend.value('verification', {}, null);
backend.value(
  'searchIndex',
  {},
  {
    enabled: false,
    settled: true,
    roomsKnown: true,
    rooms: [],
    stamp: { revision: 1, session: 'harness' },
    withheld: 0,
  }
);
backend.value('readElsewhere', {}, null);
backend.value('push', {}, { pusher: 'noToken' });
backend.value('ownPresence', {}, { presence: 'online', disabled: false, untold: false });
backend.value('incomingCalls', {}, []);
backend.value('recentEmoji', {}, { reaction: [], message: [] });
backend.keyed('typingRooms', {}, []);
backend.onStream('blockedMentions', (_params, account, b) =>
  b.value('blockedMentions', {}, { users: [] }, account)
);
backend.onStream('notifications', (params, account, b) =>
  b.value('notifications', params, null, account)
);
backend.onStream('accountData', (params, account, b) =>
  b.value('accountData', params, null, account)
);
backend.onStream('accountDataEvents', (params, account, b) =>
  b.keyed('accountDataEvents', params, [], account)
);
backend.onStream('threads', (params, account, b) => b.keyed('threads', params, [], account));
backend.onStream('mentionRecency', (params, account, b) =>
  b.value('mentionRecency', params, [], account)
);
backend.onStream('typing', (params, account, b) => b.value('typing', params, [], account));
backend.onStream('replacedPeople', (params, account, b) =>
  b.value('replacedPeople', params, [], account)
);
backend.onStream('heldHistory', (params, account, b) =>
  b.value('heldHistory', params, [], account)
);
backend.onStream('eventChanges', (params, account, b) =>
  b.value('eventChanges', params, { seq: 0, recent: [], missed: 0 }, account)
);
backend.onStream('readers', (params, account, b) => b.value('readers', params, [], account));
backend.onStream('presence', (params, account, b) => b.keyed('presence', params, [], account));
backend.onStream('userRooms', (params, account, b) =>
  b.value('userRooms', params, { shared: [], bannedIn: [] }, account)
);
backend.onStream('userVerification', (params, account, b) =>
  b.value('userVerification', params, { hasIdentity: false, verified: false }, account)
);
backend.onStream('roomState', (params, account, b) => b.keyed('roomState', params, [], account));

/** An answer a suite sets: what a command gives back, or how it is refused. */
type Answer = { result?: unknown; error?: { code: BackendError['code']; message: string } };
const answers = new Map<string, Answer>();
/** Answers for the next call of a command alone. */
const answersOnce = new Map<string, Answer>();
/** Answers to requests to the homeserver, by a part of their path; the newest first. */
const requests: { part: string; answer: Answer }[] = [];
const give = (answer: Answer): never => {
  if (answer.error) throw backendError(answer.error.code, answer.error.message);
  return answer.result as never;
};
/** The commands whose answers wait until the suite lets them go. */
const heldCommands = new Map<CommandName, Deferred<void>>();
const usually = (method: CommandName, result: unknown) =>
  backend.handle(method, async () => {
    await heldCommands.get(method)?.promise;
    const once = answersOnce.get(method);
    answersOnce.delete(method);
    return give(once ?? answers.get(method) ?? { result });
  });

const STAMP = { revision: 1, session: 'harness' };
let sent = 0;
backend.handle('timeline.send', (params) => {
  sent += 1;
  return give(
    answers.get('timeline.send') ?? {
      result: { txnId: params.txnId ?? `txn-${sent}`, already: false },
    }
  );
});
backend.handle('raw.request', ({ path }) =>
  give(requests.find(({ part }) => path.includes(part))?.answer ?? { result: {} })
);
const stateOf = new Map<string, RoomStateEvent[]>();
backend.handle('room.getState', ({ type, stateKey }) =>
  give(
    answers.get('room.getState') ?? {
      result: (stateOf.get(type) ?? [])
        .filter(
          (event) => stateKey === undefined || stateKey === null || event.stateKey === stateKey
        )
        .map((event) => ({
          type,
          state_key: event.stateKey,
          sender: event.sender,
          content: event.content,
        })),
    }
  )
);
usually('room.getStates', []);
usually('timeline.edit', { eventId: '$edit' });
usually('timeline.paginate', { reachedEnd: true });
usually('threads.more', { reachedEnd: true });
usually('room.create', { roomId: elsewhere.roomId });
usually('room.join', { roomId: elsewhere.roomId });
usually('room.invite', {});
usually('room.setState', { eventId: '$state' });
usually('room.via', ['example.org']);
usually('room.prepareToEncrypt', false);
usually('room.loadDeparted', null);
usually('homeserver.features', { reportRoom: false, reportRoomUnstable: false });
usually('prefetch.roomChoice', 'default');
usually('app.state', { sessionsLeft: [], retired: [], listedUsers: [], listedSignIns: [] });
usually('room.mentionNames', []);
usually('notifications.list', { items: [] });
usually('notifications.local', []);
usually('notifications.canDeliver', null);
usually('account.listData', []);
usually('devices.linkSupport', null);
usually('search.emoji', { items: [], stamp: STAMP });
/**
 * Whom, or which sites, the search suggests. An answer waits while it is
 * held; an ask that may not wait gets the part of it that is given.
 */
const suggested = new Map<SuggestKind, UserRef[]>();
let held:
  | { over: Promise<void>; release: () => void; part?: UserRef[]; told: Set<string> }
  | undefined;
backend.handle('search.suggest', async ({ kind, rooms, query, patienceMs }) => {
  const { part, told } = held ?? {};
  const asked = [kind, query, ...rooms].join(' ');
  if (part && kind !== 'domains' && patienceMs !== undefined && !told?.has(asked)) {
    told?.add(asked);
    return { items: part.map((one) => one.userId), people: part, partial: true, stamp: STAMP };
  }
  await held?.over;
  const given = answers.get('search.suggest');
  if (given) return give(given);
  const words = query.toLowerCase();
  const found = (suggested.get(kind) ?? []).filter((one) =>
    `${one.userId} ${one.displayName ?? ''}`.toLowerCase().includes(words)
  );
  return {
    items: found.map((one) => one.userId),
    people: kind === 'domains' ? undefined : found,
    stamp: STAMP,
  };
});
usually('search.setIndexing', null);
backend.handle('user.namesShared', async (params) => namesShared(params));
usually('call.transports', { transports: [] });
(
  [
    'accounts.setActive',
    'account.arrange',
    'account.setData',
    'crypto.recover',
    'notifications.inFront',
    'notifications.setRules',
    'notifications.muteRoom',
    'notifications.ack',
    'prefetch.setLinkPreviews',
    'presence.inUse',
    'profile.refresh',
    'room.ban',
    'room.checkMembership',
    'room.dropTyping',
    'room.kick',
    'room.leave',
    'room.markRead',
    'room.setTyping',
    'room.unban',
    'room.warm',
    'rooms.markRead',
    'session.networkChanged',
    'timeline.cancelEdit',
    'timeline.markRead',
    'user.ignore',
    'user.unignore',
  ] as const
).forEach((method) => usually(method, null));

/** A message for the room, by Alice unless said otherwise. */
type Said = {
  content: Record<string, JsonValue>;
  sender?: string;
  eventType?: string;
  edited?: boolean;
  /** The message it answers, which the line above it shows. */
  answers?: { content: Record<string, JsonValue>; sender?: string };
};

const api = {
  /** Shows these messages in the room, oldest first, in place of the ones there. */
  show(...said: Said[]) {
    show += 1;
    timeline.apply(
      { op: 'clear' },
      {
        op: 'append',
        values: said.map(
          (
            { content, sender = '@alice:example.org', eventType, edited, answers: answered },
            index
          ) =>
            eventItem({
              id: `said-${show}-${index}`,
              eventId: `$said-${show}-${index}`,
              sender,
              ts: 1_700_000_000_000 + index * 3_600_000,
              isOwn: sender === ME,
              editable: sender === ME,
              edited: edited ?? false,
              inReplyTo: answered && {
                eventId: '$answered',
                event: {
                  t: 'ready',
                  event: {
                    eventId: '$answered',
                    sender: answered.sender ?? '@bob:example.org',
                    ts: 1_700_000_000_000,
                    local: false,
                    failed: false,
                    body: { t: 'message', eventType: 'm.room.message', content: answered.content },
                  },
                },
              },
              body: { t: 'message', eventType: eventType ?? 'm.room.message', content },
            })
        ),
      }
    );
  },
  /** The message in this place says something else now, as after an edit. */
  change(index: number, content: Record<string, JsonValue>) {
    const item = timeline.items()[index];
    if (item.kind !== 'event' || item.body.t !== 'message') return;
    timeline.replace(item.id, { ...item, edited: true, body: { ...item.body, content } });
  },
  /** The room's topic. */
  topic(topic: string) {
    const summary = { ...details.get().summary, topic };
    rooms.upsert(summary);
    details.set({ ...details.get(), summary });
  },
  /** What a member is called now. */
  rename: (userId: string, displayName?: string) => members.upsert(member({ userId, displayName })),
  /** Someone in the room, or who was in it. */
  member: (fields: Partial<Member> & Pick<Member, 'userId'>) => members.upsert(member(fields)),
  /** Another room, joined just now. */
  joined: (roomId: string, name: string) => rooms.upsert(roomSummary({ roomId, name })),
  /** Whom the search suggests, the latest first; of sites, each as an ID. */
  suggest(kind: SuggestKind, ...found: UserRef[]) {
    suggested.set(kind, found);
  },
  /** Lets what the search suggests wait until it is released. */
  /** With `part`, what is asked is first answered with these, as not all. */
  holdSuggestions(part?: UserRef[]) {
    let release = () => {};
    const over = new Promise<void>((resolve) => {
      release = resolve;
    });
    held = { over, release, part, told: new Set() };
  },
  releaseSuggestions() {
    held?.release();
    held = undefined;
  },
  /** The emoji reacted with most, the most used first. */
  reactedWith: (...keys: string[]) =>
    backend
      .fixture('recentEmoji', {})
      ?.set({ reaction: keys.map((key) => ({ key })), message: [] }),
  /** The user's own power in the room, and other levels of the room. */
  power(level: number, more: Record<string, JsonValue> = {}) {
    details.set({
      ...details.get(),
      powerLevels: { ...levels, ...more, users: { [ME]: level } },
      ownPowerLevel: level,
    });
  },
  /** One event of the room's state, as reading it from the backend gives it. */
  state(type: string, stateKey: string, content: JsonValue) {
    const event: RoomStateEvent = { stateKey, sender: ME, content };
    stateOf.set(type, [
      ...(stateOf.get(type) ?? []).filter((other) => other.stateKey !== stateKey),
      event,
    ]);
    backend.fixture('roomState', { roomId: HERE, type })?.upsert(event);
  },
  /** One piece of the account's data. */
  accountData: (type: string, content: JsonValue) =>
    backend.fixture('accountData', { type })?.set(content),
  /** How a command is answered from now on; without an answer, as at the start. */
  answer(method: CommandName, answer?: Answer) {
    if (answer) answers.set(method, answer);
    else answers.delete(method);
  },
  /** How the next call of a command is answered, and none after it. */
  answerOnce: (method: CommandName, answer: Answer) => void answersOnce.set(method, answer),
  /** A command waits for its answer until `release`. */
  hold: (method: CommandName) => void heldCommands.set(method, deferred<void>()),
  release(method: CommandName) {
    heldCommands.get(method)?.resolve();
    heldCommands.delete(method);
  },
  /** The same for requests to the homeserver whose path has this part. */
  answerRequest: (part: string, answer: Answer) => requests.unshift({ part, answer }),
};
let show = 0;

declare global {
  interface Window {
    wholeApp: typeof api;
  }
}
window.wholeApp = api;
exposeMockBackend(backend);

const config: ClientConfig = { hashRouter: { enabled: true, basename: '/' } };
const size = window.innerWidth < 750 ? ScreenSize.Mobile : ScreenSize.Desktop;
if (window.location.hash === '') {
  window.history.replaceState(null, '', `#/home/${encodeURIComponent(HERE)}/`);
}
document.body.classList.add(configClass, varsClass);
const portal = document.getElementById('portalContainer')!;
/** What `App` listens to for every page. */
function Listening() {
  useCompositionEndTracking();
  return null;
}
const start = () =>
  createRoot(document.getElementById('root')!).render(
    <TooltipContainerProvider value={portal}>
      <PopOutContainerProvider value={portal}>
        <OverlayContainerProvider value={portal}>
          <ScreenSizeProvider value={size}>
            <ClientConfigProvider value={config}>
              <JotaiProvider store={getDefaultStore()}>
                <MockBackendProvider backend={backend}>
                  <Listening />
                  <DesktopExternalLinkManager />
                  <RouterProvider router={createRouter(config, size, backend.app)} />
                </MockBackendProvider>
              </JotaiProvider>
            </ClientConfigProvider>
          </ScreenSizeProvider>
        </OverlayContainerProvider>
      </PopOutContainerProvider>
    </TooltipContainerProvider>
  );
// As the app starts: once the accounts are known, or it asks for a sign-in.
const { accounts } = backend.app;
if (accounts.all().length > 0) start();
else {
  const stop = accounts.subscribe(() => {
    if (accounts.all().length === 0) return;
    stop();
    start();
  });
}
