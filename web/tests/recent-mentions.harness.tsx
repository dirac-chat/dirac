// Real menu, settings, focus trap and mobile drawer; synthetic room, no account/network.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import FocusTrap from 'focus-trap-react';
import { createClient, Room, MatrixEvent, User, UserEvent } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { Provider, createStore } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configClass, varsClass, OverlayContainerProvider } from 'folds';
import parse from 'html-dom-parser';
import { settingsAtom } from '../src/app/state/settings';
import { BackendClient, Transport } from '../src/backend/client';
import { AccountProvider, BackendProvider } from '../src/backend/hooks';
import { Replica } from '../src/backend/replica';
import type { Down, IndexState, SearchPage, SearchParams, Up } from '../src/backend/protocol.gen';
import { getNotificationText, walkNotificationText } from '../src/app/notifications/matching';
import { matchesRecentMention } from '../src/app/notifications/mentions';
import { sanitizeCustomHtml } from '../src/app/utils/sanitize';
import 'folds/dist/style.css';
import '../src/index.css';
import { MatrixClientProvider } from '../src/app/hooks/useMatrixClient';
import { MediaClientProvider } from '../src/app/hooks/useMediaClient';
import { SpecVersionsProvider } from '../src/app/hooks/useSpecVersions';
import { PowerLevelsContextProvider } from '../src/app/hooks/usePowerLevels';
import { ThemeContextProvider, LightTheme } from '../src/app/hooks/useTheme';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { PopOut } from '../src/app/components/popout/PopOut';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../src/app/components/drawer/focusTrap';
import { RoomMentionsMenu } from '../src/app/features/room/room-mentions-menu/RoomMentionsMenu';
import { NotificationText, NotificationTextProvider } from '../src/app/components/NotificationText';

import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { RoomNotificationOverridesProvider } from '../src/app/state/hooks/roomNotificationOverrides';
import { makeRoomNotificationOverridesAtom } from '../src/app/state/roomNotificationOverrides';

const overrides = makeRoomNotificationOverridesAtom('@me:test');
const hiddenMedia = makeHiddenMediaAtom('@me:test');
const mobile = new URLSearchParams(window.location.search).has('mobile');
const mx = createClient({ baseUrl: 'https://example.invalid', userId: '@me:test' });
const room = new Room('!mentions:test', mx, '@me:test');
mx.store.storeRoom(room);
const params = new URLSearchParams(window.location.search);
const roomName = params.has('roomname');
// The room is encrypted and picked for indexing: its mentions come from the
// backend's index, which this page plays, not from its timeline.
const indexed = params.has('indexed');
const store = createStore();
store.set(settingsAtom, {
  ...store.get(settingsAtom),
  encryptedSearchIndex: true,
  recentMentionsIncludeNames: roomName,
});
const user = new User('@me:test');
if (params.has('symbols')) user.displayName = '🦊';
if (roomName) user.displayName = 'GlobalAlias';
mx.store.storeUser(user);
const rename = (displayname: string) => {
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: 'm.room.member',
      state_key: '@me:test',
      room_id: room.roomId,
      content: { membership: 'join', displayname },
    }),
  ]);
  // The SDK store also learns global User names from membership events. Model
  // a separate profile/presence update so this fixture keeps the names distinct.
  if (roomName) {
    user.setDisplayName('GlobalAlias');
    mx.emit(UserEvent.DisplayName, new MatrixEvent({}), user);
  }
};
if (roomName) rename('ChannelAlias');
const events = new Map<string, MatrixEvent>();
mx.fetchRoomEvent = async (_roomId, id) => {
  const event = events.get(id);
  if (!event) throw new Error('Unknown fixture event');
  return event.event;
};
/** The account's backend, as far as the mentions menu asks it. */
type Request = Extract<Up, { t: 'req' }>;
/** A message search: the client built its params to that type. */
const isSearch = (up: Request): up is Request & { params: SearchParams } =>
  up.method === 'search.messages';

/* eslint-disable class-methods-use-this */
class FakeBackend implements Transport {
  onMessage: (down: Down) => void = () => undefined;

  state(): IndexState {
    return {
      enabled: true,
      settled: true,
      removals: 0,
      rooms: indexed
        ? [
            {
              roomId: room.roomId,
              messages: events.size,
              picked: true,
              history: 'fetching',
              waitingForKeys: 0,
            },
          ]
        : [],
    };
  }

  /** What the index finds: by `m.mentions`, or by a whole word, newest first. */
  search(args: SearchParams): SearchPage {
    const term = (args.terms ?? '').toLowerCase();
    const found = [...events.values()]
      .map((event) => event.event)
      .filter((event) => {
        const content = event.content ?? {};
        if (args.mentionsMe) {
          const ids: string[] = content['m.mentions']?.user_ids ?? [];
          return ids.includes('@me:test');
        }
        return !!term && String(content.body).toLowerCase().split(' ').includes(term);
      })
      .sort((a, b) => (b.origin_server_ts ?? 0) - (a.origin_server_ts ?? 0));
    const start = Number(args.cursor ?? 0);
    const end = start + args.limit;
    return {
      results: found.slice(start, end).map((event) => ({ event, reactions: [] })),
      next: end < found.length ? String(end) : undefined,
    };
  }

  send(up: Up) {
    if (up.t === 'sub') {
      if (up.stream === 'searchIndex') {
        this.onMessage({ t: 'snap', sub: up.id, seq: 0, data: this.state() });
      }
      return;
    }
    if (up.t !== 'req') return;
    if (isSearch(up)) {
      const result = this.search(up.params);
      setTimeout(() => this.onMessage({ t: 'res', id: up.id, ok: true, result }), 20);
      return;
    }
    this.onMessage({
      t: 'res',
      id: up.id,
      ok: false,
      error: { code: 'bad_request', message: `the harness does not answer ${up.method}` },
    });
  }

  async stage(): Promise<never> {
    throw new Error('the harness takes no files');
  }
}
const replica = new Replica(new BackendClient(new FakeBackend()), { linger: 0 });

async function prepare() {
  if (indexed) {
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: 'm.room.encryption',
        state_key: '',
        room_id: room.roomId,
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      }),
    ]);
    // Only in the index: the timeline has none of them.
    for (let i = 0; i < 1500; i += 1) {
      const id = `$${String(i).padStart(4, '0')}`;
      const content =
        i < 45
          ? { msgtype: 'm.text', body: `me mention ${i}`, 'm.mentions': { user_ids: ['@me:test'] } }
          : { msgtype: 'm.text', body: `unrelated ${i}` };
      events.set(
        id,
        new MatrixEvent({
          event_id: id,
          room_id: room.roomId,
          sender: '@other:test',
          origin_server_ts: i,
          type: 'm.room.message',
          content,
        })
      );
    }
    return;
  }
  if (!roomName) return;
  Array.from({ length: 10 }, (_, i) => {
    const id = `$${String(i).padStart(4, '0')}`;
    const content = {
      msgtype: 'm.text',
      body: i < 45 ? `${roomName ? 'ChannelAlias' : 'me 🦊'} mention ${i}` : `unrelated ${i}`,
    };
    events.set(
      id,
      new MatrixEvent({
        event_id: id,
        room_id: room.roomId,
        sender: '@other:test',
        origin_server_ts: i,
        type: 'm.room.message',
        content,
      })
    );
    return id;
  });
  room.addLiveEvents([...events.values()], { addToState: false });
  Object.assign(window, {
    mentionHarness: {
      rename,
      events,
      matchesRecentMention,
      notificationTextParity: (html: string) => {
        let rendered = '';
        parse(sanitizeCustomHtml(html)).forEach((node) =>
          walkNotificationText(node, (value) => {
            rendered += value;
          })
        );
        return {
          rendered: rendered.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase(),
          canonical: getNotificationText({
            format: 'org.matrix.custom.html',
            formatted_body: html,
          }),
        };
      },
    },
  });
}
document.body.classList.add(configClass, varsClass, ...LightTheme.classNames);
function Harness() {
  const [anchor, setAnchor] = useState<DOMRect>();
  return (
    <>
      {roomName && (
        <div data-testid="room-name-highlights">
          <NotificationTextProvider roomId={room.roomId} senderId="@other:test">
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
            <RoomMentionsMenu room={room} requestClose={() => setAnchor(undefined)} />
          </FocusTrap>
        }
      />
    </>
  );
}
prepare().then(() =>
  createRoot(document.getElementById('root')!).render(
    <Provider store={store}>
      <BackendProvider replica={replica}>
        <AccountProvider account="@me:test">
          <QueryClientProvider client={new QueryClient()}>
            <MemoryRouter>
              <MatrixClientProvider value={mx}>
                <MediaClientProvider value={mx}>
                  <SpecVersionsProvider value={{ versions: ['v1.11'], unstable_features: {} }}>
                    <PowerLevelsContextProvider value={{}}>
                      <ThemeContextProvider value={LightTheme}>
                        <ScreenSizeProvider value={mobile ? ScreenSize.Mobile : ScreenSize.Desktop}>
                          <OverlayContainerProvider
                            value={document.getElementById('portalContainer')!}
                          >
                            <HiddenMediaProvider value={hiddenMedia}>
                              <RoomNotificationOverridesProvider value={overrides}>
                                <Harness />
                              </RoomNotificationOverridesProvider>
                            </HiddenMediaProvider>
                          </OverlayContainerProvider>
                        </ScreenSizeProvider>
                      </ThemeContextProvider>
                    </PowerLevelsContextProvider>
                  </SpecVersionsProvider>
                </MediaClientProvider>
              </MatrixClientProvider>
            </MemoryRouter>
          </QueryClientProvider>
        </AccountProvider>
      </BackendProvider>
    </Provider>
  )
);
