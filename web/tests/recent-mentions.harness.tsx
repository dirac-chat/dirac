// The Recent Mentions menu on the mock backend, in its popout on desktop and
// its drawer on mobile, with the real focus trap. `room.mentions` answers
// from a short history in which another member mentions the user.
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
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { StateEvent } from '../src/types/matrix/room';
import type { EventItem } from '../src/backend/protocol.gen';
import {
  MockBackend,
  MockBackendProvider,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import { eventItem, member, roomDetails, roomSummary, textBody } from './support/fixtures';

const mobile = new URLSearchParams(window.location.search).has('mobile');
const roomId = '!mentions:example.org';
const backend = new MockBackend({ account: '@me:example.org', displayName: 'Me' });
const summary = roomSummary({ roomId, name: 'Mentions' });
backend.keyed('rooms', {}, [summary]);
backend.value('room', { roomId }, roomDetails(summary));
// The room sets no power level tags: senders show without one.
backend.keyed('roomState', { roomId, type: StateEvent.PowerLevelTags }, []);
backend.keyed('members', { roomId }, [
  member({ userId: backend.account, displayName: 'Me' }),
  member({ userId: '@other:example.org', displayName: 'Other' }),
]);

// Ten messages from another member, newest first; the even ones mention the
// user by ID, the odd ones by name only.
const history = Array.from({ length: 10 }, (_, index) => {
  const n = 9 - index;
  return eventItem({
    id: `item-${n}`,
    eventId: `$mention${n}`,
    sender: '@other:example.org',
    ts: 1_700_000_000_000 + n * 60_000,
    body: textBody(n % 2 === 0 ? `@me:example.org mention ${n}` : `Me mention ${n}`),
  }) as EventItem;
});
const mentionsUser = (n: number, names: boolean) => names || n % 2 === 0;
backend.handle('room.mentions', async (params) => ({
  found: history
    .filter((_, index) => mentionsUser(9 - index, params.names ?? false))
    .map((item) => ({ eventId: item.eventId ?? item.id, ts: item.ts })),
  scanned: history.length,
  undecryptable: 0,
  newest: history[0].eventId,
  oldestTs: history[history.length - 1].ts,
  reached: params.until !== undefined,
  changed: [],
  names: params.names ? ['Me', 'me'] : [],
}));
backend.handle('room.mention', async (params) => {
  const index = history.findIndex((item) => item.eventId === params.eventId);
  return {
    item:
      index !== -1 && mentionsUser(9 - index, params.names ?? false) ? history[index] : undefined,
  };
});
backend.handle('room.stopMentions', async () => null);
exposeMockBackend(backend);

const store = createStore();
document.body.classList.add(configClass, varsClass, ...LightTheme.classNames);

function Harness() {
  const [anchor, setAnchor] = useState<DOMRect>();
  return (
    <>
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
                <Harness />
              </HiddenMediaProvider>
            </OverlayContainerProvider>
          </ScreenSizeProvider>
        </ThemeContextProvider>
      </MockBackendProvider>
    </MemoryRouter>
  </Provider>
);
