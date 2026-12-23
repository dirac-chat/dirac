// Two dialogs of a room with controls of their own, on the mock backend: a
// new poll and the jump to a time. One synthetic room, no account.
//
// `?dialog=` takes `poll` or `jump`; `mobile` is the phone's layout.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { Provider } from 'jotai';
import { configClass, varsClass, OverlayContainerProvider } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import {
  MockBackend,
  MockBackendProvider,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import { roomDetails, roomSummary } from './support/fixtures';
import { ThemeContextProvider, LightTheme } from '../src/app/hooks/useTheme';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { PollCreateDialog } from '../src/app/components/poll-create/PollCreateDialog';
import { ClientInitStorageAtom } from '../src/app/pages/client/ClientInitStorageAtom';
import { JumpToTime } from '../src/app/features/room/jump-to-time/JumpToTime';

const params = new URLSearchParams(window.location.search);
const me = '@me:example.org';
const roomId = '!room:example.org';
const backend = new MockBackend({ account: me });

const summary = roomSummary({ roomId, name: 'Test room' });
backend.keyed('rooms', {}, [summary]);
backend.value(
  'room',
  { roomId },
  roomDetails(summary, { version: '10', powerLevels: { users: { [me]: 100 } } })
);
backend.onStream('roomState', (query, _account, b) =>
  b.keyed(
    'roomState',
    query,
    query.type === 'm.room.create'
      ? [{ stateKey: '', eventId: '$create', sender: me, content: { room_version: '10' } }]
      : []
  )
);
exposeMockBackend(backend);

document.body.classList.add(configClass, varsClass);
document.documentElement.classList.add(LightTheme.id);

const nothing = () => undefined;

createRoot(document.getElementById('root')!).render(
  <MockBackendProvider backend={backend} media={fixtureMediaClient(me)}>
    <Provider>
      <MemoryRouter>
        <ThemeContextProvider value={LightTheme}>
          <ScreenSizeProvider value={params.has('mobile') ? ScreenSize.Mobile : ScreenSize.Desktop}>
            <OverlayContainerProvider value={document.getElementById('portalContainer')!}>
              <ClientInitStorageAtom>
                {params.get('dialog') === 'poll' ? (
                  <PollCreateDialog
                    roomId={roomId}
                    focus={{ t: 'live' }}
                    showHidden={false}
                    onClose={nothing}
                  />
                ) : (
                  <JumpToTime roomId={roomId} onCancel={nothing} onSubmit={nothing} />
                )}
              </ClientInitStorageAtom>
            </OverlayContainerProvider>
          </ScreenSizeProvider>
        </ThemeContextProvider>
      </MemoryRouter>
    </Provider>
  </MockBackendProvider>
);
