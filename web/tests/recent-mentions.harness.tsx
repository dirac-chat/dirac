// The Recent Mentions menu on the mock backend, in its popout on desktop and
// its drawer on mobile, with the real focus trap. `room.mentions` answers
// from a short history in which another member mentions the user. With
// `?indexed` the room is encrypted and picked for indexing: its mentions come
// from the backend's index, which this page plays, and no live scan is asked.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import FocusTrap from 'focus-trap-react';
import { MemoryRouter } from 'react-router-dom';
import { Provider, createStore } from 'jotai';
import { configClass, varsClass, OverlayContainerProvider } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import { ThemeContextProvider, LightTheme } from '../src/app/hooks/useTheme';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { PopOut } from '../src/app/components/popout/PopOut';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../src/app/components/drawer/focusTrap';
import { RoomMentionsMenu } from '../src/app/features/room/room-mentions-menu/RoomMentionsMenu';
import { NotificationText, NotificationTextProvider } from '../src/app/components/NotificationText';
import { RoomNotificationOverridesProvider } from '../src/app/state/hooks/roomNotificationOverrides';
import { makeRoomNotificationOverridesAtom } from '../src/app/state/roomNotificationOverrides';
import { settingsAtom } from '../src/app/state/settings';
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { StateEvent } from '../src/types/matrix/room';
import type { EventItem, IndexState, SearchPage, SearchParams } from '../src/backend/protocol.gen';
import {
  MockBackend,
  MockBackendProvider,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import { eventItem, member, roomDetails, roomSummary, textBody } from './support/fixtures';

const params = new URLSearchParams(window.location.search);
const mobile = params.has('mobile');
const indexed = params.has('indexed');
const roomName = params.has('roomname');
let alias = 'ChannelAlias';
const namesNow = () => [alias || 'GlobalAlias', 'me'];
// With `?offline` the homeserver cannot be reached: the menu has only what
// this device holds.
const offline = params.has('offline');
// With `?opening` the index is still opening when the menu opens, and ready
// a moment later.
const opening = params.has('opening');
// With `?hold` the homeserver's history pages wait for `mentionHarness.release()`,
// and message 1 mentions only the global profile's name.
let holding = params.has('hold');
let held: Array<() => void> = [];
const globalOnly = (n: number) => params.has('hold') && n === 1;
// With `?blocking` a third member sends every fifth mention, and
// `mentionHarness.block(users)` sets who is blocked from mentioning the user,
// as another device would: what the backend reads then leaves their mentions
// out, and each card takes a while to read. The index holds 250 mentions,
// several pages (ten with `few`, one page); a history page asked for down
// to the scan's top holds nothing new.
const blocking = params.has('blocking');
const NOISY = '@noisy:example.org';
let blockedNow: string[] = [];
const noisy = (n: number) => blocking && n % 5 === 0;
const shut = (sender: string) => blockedNow.includes(sender);
let searches = 0;
// With `?changes` the history goes on below the first page, and the page
// after it, held until `mentionHarness.releaseTail()`, finds nothing and
// names an edit of a message elsewhere as changed.
const changesTail = params.has('changes');
let releaseTail: (() => void) | undefined;
const tailHeld = new Promise<void>((resolve) => {
  releaseTail = resolve;
});
const roomId = '!mentions:example.org';
const backend = new MockBackend({
  account: '@me:example.org',
  displayName: roomName ? 'GlobalAlias' : 'Me',
});
const summary = roomSummary({ roomId, name: 'Mentions', encrypted: indexed });
backend.keyed('rooms', {}, [summary]);
backend.value('room', { roomId }, roomDetails(summary));
// The room sets no power level tags: senders show without one.
backend.keyed('roomState', { roomId, type: StateEvent.PowerLevelTags }, []);
const roster = backend.keyed('members', { roomId }, [
  member({ userId: backend.account, displayName: roomName ? alias : 'Me' }),
  member({ userId: '@other:example.org', displayName: 'Other' }),
  ...(blocking ? [member({ userId: NOISY, displayName: 'Noisy' })] : []),
]);
const blockedList = backend.value('blockedMentions', {}, { users: [] });

// Ten messages from another member, newest first; the even ones mention the
// user by ID, the odd ones by name only.
const fixtureAlias = roomName ? 'ChannelAlias' : 'Me';
const history = Array.from({ length: 10 }, (_, index) => {
  const n = 9 - index;
  return eventItem({
    id: `item-${n}`,
    eventId: `$mention${n}`,
    sender: noisy(n) ? NOISY : '@other:example.org',
    ts: 1_700_000_000_000 + n * 60_000,
    body: textBody(
      n % 2 === 0
        ? `@me:example.org mention ${n}`
        : `${globalOnly(n) ? 'GlobalAlias' : fixtureAlias} mention ${n}`
    ),
  }) as EventItem;
});
// Messages deleted while the menu is open.
const deleted = new Set<string>();
const mentionsUser = (n: number, names: boolean) =>
  !deleted.has(`$mention${n}`) &&
  !(noisy(n) && shut(NOISY)) &&
  (n % 2 === 0 ||
    (names && (!roomName || namesNow().includes(globalOnly(n) ? 'GlobalAlias' : fixtureAlias))));

// What the index holds with `?indexed`: 1500 messages of another member, the
// first 45 mentioning the user. None of them is in a page of `room.mentions`.
type IndexedEvent = {
  event_id: string;
  room_id: string;
  sender: string;
  origin_server_ts: number;
  type: string;
  content: { msgtype: string; body: string; 'm.mentions'?: { user_ids: string[] } };
};
const indexedEvents: IndexedEvent[] = indexed
  ? Array.from({ length: 1500 }, (_, i) => ({
      event_id: `$${String(i).padStart(4, '0')}`,
      room_id: roomId,
      sender: noisy(i) ? NOISY : '@other:example.org',
      origin_server_ts: 1_700_000_000_000 + i * 1000,
      type: 'm.room.message',
      content:
        i < (blocking ? (params.has('few') ? 10 : 250) : 45)
          ? {
              msgtype: 'm.text',
              body: `${roomName ? fixtureAlias : 'me'} mention ${i}`,
              ...(roomName ? {} : { 'm.mentions': { user_ids: [backend.account] } }),
            }
          : { msgtype: 'm.text', body: `unrelated ${i}` },
    }))
  : [];
// The index's one session, and nothing narrowed: replies hold. Once
// `withholdMentions` was called, the room waits for a deletion to be applied:
// the stamp moves on and every card is withheld.
let withheldNow = false;
let stamp = { revision: 1, session: 'harness' };
const indexState = (): IndexState => ({
  roomsKnown: true,
  enabled: true,
  settled: true,
  stamp,
  withheld: withheldNow ? 1 : 0,
  rooms: indexed
    ? [
        {
          roomId,
          messages: indexedEvents.length,
          picked: true,
          history: 'fetching',
          waitingForKeys: 0,
          missing: 0,
          progress: {
            headEvent: null,
            headTs: null,
            backToken: null,
            failures: 0,
            retryAt: null,
            pendingGaps: 0,
            nextGap: null,
          },
        },
      ]
    : [],
});
const searchIndex = backend.value(
  'searchIndex',
  {},
  opening ? { ...indexState(), roomsKnown: false, rooms: [], unavailable: 'opening' } : indexState()
);
if (opening) setTimeout(() => searchIndex.set(indexState()), 500);
/** What the index finds: by `m.mentions`, or by a whole word, newest first. */
backend.handle('search.messages', async (args: SearchParams): Promise<SearchPage> => {
  searches += 1;
  const term = (args.terms ?? '').toLowerCase();
  const found = indexedEvents
    .filter((event) => {
      if (args.mentionsMe) return !!event.content['m.mentions']?.user_ids.includes(backend.account);
      return !!term && event.content.body.toLowerCase().split(' ').includes(term);
    })
    .sort((a, b) => b.origin_server_ts - a.origin_server_ts);
  const start = Number(args.cursor ?? 0);
  const end = start + args.limit;
  return {
    results: found.slice(start, end).map((event) => ({ event, reactions: [] })),
    next: end < found.length ? String(end) : undefined,
    stamp,
  };
});
backend.handle('room.mentionNames', async () => (roomName ? namesNow() : ['Me', 'me']));
/** An indexed message as `room.mention` reads it: only while it mentions the user. */
const indexedItem = (eventId: string): EventItem | undefined => {
  const event = indexedEvents.find((e) => e.event_id === eventId);
  if (!event || shut(event.sender)) return undefined;
  if (roomName) {
    if (!namesNow().some((name) => event.content.body.startsWith(`${name} `))) return undefined;
  } else if (!event.content['m.mentions']) return undefined;
  return eventItem({
    id: `item-${eventId}`,
    eventId,
    sender: event.sender,
    ts: event.origin_server_ts,
    body: textBody(event.content.body),
  }) as EventItem;
};
backend.handle('room.mentions', async (params) => {
  if (offline) throw new Error('The homeserver cannot be reached.');
  if (changesTail && params.from === 'older') {
    await tailHeld;
    return {
      found: [],
      scanned: 5,
      undecryptable: 0,
      reached: false,
      changed: ['$elsewhere'],
      names: params.names ? ['Me', 'me'] : [],
    };
  }
  if (blocking && params.until !== undefined) {
    return {
      found: [],
      scanned: 0,
      undecryptable: 0,
      reached: true,
      changed: [],
      names: params.names ? ['Me', 'me'] : [],
    };
  }
  // Read under the names of when it was asked for, answered when released.
  const page = {
    found: history
      .filter((_, index) => mentionsUser(9 - index, params.names ?? false))
      .map((item) => ({ eventId: item.eventId ?? item.id, ts: item.ts })),
    scanned: history.length,
    undecryptable: 0,
    newest: history[0].eventId,
    oldestTs: history[history.length - 1].ts,
    ...(changesTail && params.until === undefined ? { end: 'older' } : {}),
    reached: params.until !== undefined,
    changed: [],
    names: params.names ? (roomName ? namesNow() : ['Me', 'me']) : [],
  };
  if (holding) await new Promise<void>((resolve) => held.push(resolve));
  return page;
});
backend.handle('room.mention', async (params) => {
  if (blocking) {
    await new Promise((resolve) => {
      setTimeout(resolve, 400);
    });
  }
  if (withheldNow) return { item: undefined, stamp, withheld: true };
  if (indexed) return { item: indexedItem(params.eventId), stamp, withheld: false };
  const index = history.findIndex((item) => item.eventId === params.eventId);
  return {
    item:
      index !== -1 && mentionsUser(9 - index, params.names ?? false) ? history[index] : undefined,
    stamp,
    withheld: false,
  };
});
backend.handle('room.stopMentions', async () => null);
// What this device holds: offline, the whole history; otherwise nothing that
// mentions the user, so the list comes from the scan or the index.
backend.handle('room.mentionsLoaded', async (params) => ({
  found: offline
    ? history
        .filter((_, index) => mentionsUser(9 - index, params.names ?? false))
        .map((item) => ({ eventId: item.eventId ?? item.id, ts: item.ts }))
    : [],
  scanned: 0,
  undecryptable: 0,
  reached: false,
  changed: [],
  names: params.names ? (roomName ? namesNow() : ['Me', 'me']) : [],
}));
const eventChanges = backend.value('eventChanges', { roomId }, { seq: 0, recent: [], missed: 0 });
/** Deletes message `n` as sync would bring it: it no longer mentions anyone. */
Object.assign(window, {
  mentionHarness: {
    rename: (name: string) => {
      alias = name;
      // An empty name takes the nickname away, as a membership event without one does.
      roster.upsert(member({ userId: backend.account, displayName: name || undefined }));
    },
    /** Who is blocked from mentioning the user, set as another device would. */
    block: (users: string[]) => {
      blockedNow = users;
      blockedList.set({ users });
    },
    /** Answers the held page below the first (`?changes`). */
    releaseTail: () => releaseTail?.(),
    /** How many pages of the index were asked for. */
    searches: () => searches,
    /** How many history pages are waiting to be answered. */
    held: () => held.length,
    /** Answers the waiting pages and every later one at once. */
    release: () => {
      holding = false;
      held.forEach((resolve) => resolve());
      held = [];
    },
  },
  deleteMention: (n: number) => {
    const eventId = `$mention${n}`;
    deleted.add(eventId);
    const seq = deleted.size;
    eventChanges.set({ seq, recent: [{ seq, eventId }], missed: 0 });
  },
  withholdMentions: () => {
    withheldNow = true;
    stamp = { revision: 2, session: 'harness' };
    searchIndex.set(indexState());
  },
});
backend.value('accountData', { type: 'm.ignored_user_list' }, null);
exposeMockBackend(backend);

const store = createStore();
if (roomName)
  store.set(settingsAtom, { ...store.get(settingsAtom), recentMentionsIncludeNames: true });
document.body.classList.add(configClass, varsClass);
document.documentElement.classList.add(LightTheme.id);

function Harness() {
  const [anchor, setAnchor] = useState<DOMRect>();
  return (
    <>
      {roomName && (
        <div data-testid="room-name-highlights">
          <NotificationTextProvider roomId={roomId} senderId="@other:example.org">
            <NotificationText
              text="ChannelAlias GlobalAlias me RenamedAlias"
              render={(text) => text}
            />
          </NotificationTextProvider>
        </div>
      )}
      <button
        type="button"
        onClick={(event) => setAnchor(event.currentTarget.getBoundingClientRect())}
      >
        Open mentions
      </button>
      <button type="button" style={{ position: 'fixed', bottom: 0, left: 0 }}>
        Outside
      </button>
      <PopOut
        anchor={anchor}
        position="Bottom"
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              returnFocusOnDeactivate: false,
              onDeactivate: () => setAnchor(undefined),
              clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
              allowOutsideClick: drawerAwareAllowOutsideClick,
              isKeyForward: (event: KeyboardEvent) => event.key === 'ArrowDown',
              isKeyBackward: (event: KeyboardEvent) => event.key === 'ArrowUp',
            }}
          >
            <RoomMentionsMenu
              room={summary}
              direct={false}
              requestClose={() => setAnchor(undefined)}
            />
          </FocusTrap>
        }
      />
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <Provider store={store}>
    <MemoryRouter>
      <MockBackendProvider backend={backend} media={fixtureMediaClient(backend.account)}>
        <ThemeContextProvider value={LightTheme}>
          <ScreenSizeProvider value={mobile ? ScreenSize.Mobile : ScreenSize.Desktop}>
            <OverlayContainerProvider value={document.getElementById('portalContainer')!}>
              <HiddenMediaProvider value={makeHiddenMediaAtom(backend.account)}>
                <RoomNotificationOverridesProvider
                  value={makeRoomNotificationOverridesAtom(backend.account)}
                >
                  <Harness />
                </RoomNotificationOverridesProvider>
              </HiddenMediaProvider>
            </OverlayContainerProvider>
          </ScreenSizeProvider>
        </ThemeContextProvider>
      </MockBackendProvider>
    </MemoryRouter>
  </Provider>
);
