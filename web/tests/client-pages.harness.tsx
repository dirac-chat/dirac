// The app's own router with everything it mounts for a signed-in account, on a
// backend played here: the layouts, the pages, the room list, the call and
// what opens over them are the app's. The layout follows the window's width,
// as in the app. The address after the page's `#` is the app's address.
// `call-layers` and `page-addresses` drive it.
//
// `?banner` starts with the connection lost, which puts a banner across the
// top. An Android user agent gives the page the insets of the Android app
// (`--android-inset-*`).

import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider, getDefaultStore } from 'jotai';
import { RouterProvider } from 'react-router-dom';
import {
  OverlayContainerProvider,
  PopOutContainerProvider,
  TooltipContainerProvider,
  configClass,
  varsClass,
} from 'folds';
import 'folds/dist/style.css';
import '@fontsource/inter/variable.css';
import '../src/index.css';
import '../src/colors.css';
import { BelowTopBanner, TopBanner } from '../src/app/components/TopBanner';
import { ClientConfig, ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { ScreenSizeProvider, useScreenSize } from '../src/app/hooks/useScreenSize';
import { createRouter } from '../src/app/pages/Router';
import { handleAndroidBack } from '../src/app/pages/client/androidBack';
import { StateEvent } from '../src/types/matrix/room';
import { CALL_ROOM_TYPE } from '../src/app/state/rooms';
import type { CallUpdate, RoomCall, RoomSummary } from '../src/backend/protocol.gen';
import {
  KeyedFixture,
  MockBackend,
  MockBackendProvider,
  ValueFixture,
  exposeMockBackend,
} from './support/mockBackend';
import { eventItem, member, roomDetails, roomSummary, textBody } from './support/fixtures';

const ME = '@me:example.org';
const FRIEND = '@friend:example.org';

document.body.classList.add(configClass, varsClass);
if (/Android/i.test(window.navigator.userAgent)) {
  document.body.dataset.platform = 'android';
  document.documentElement.style.setProperty('--android-inset-top', '32px');
  document.documentElement.style.setProperty('--android-inset-bottom', '24px');
}

const call: RoomCall = {
  participants: [FRIEND],
  devices: 1,
  mine: false,
  members: [{ userId: FRIEND, deviceId: 'FRIEND', audioOnly: false }],
};
const VOICE = '!voice:example.org';
const summaries: RoomSummary[] = [
  roomSummary({ roomId: '!lounge:example.org', name: 'Lounge', joinRule: 'invite' }),
  roomSummary({
    roomId: VOICE,
    name: 'Voice Deck',
    joinRule: 'invite',
    roomType: CALL_ROOM_TYPE,
    call,
    hasActiveCall: true,
  }),
  roomSummary({ roomId: '!harbor:example.org', name: 'Harbor', isSpace: true }),
  roomSummary({ roomId: '!dock:example.org', name: 'Dock', joinRule: 'invite' }),
];

const backend = new MockBackend({ account: ME, displayName: 'Me' });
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
    recovery: 'enabled',
    verified: true,
    verificationError: false,
    verificationChecking: false,
    identityReplaced: false,
    identityDamaged: false,
    identityMissing: false,
  }
);
const rooms = backend.keyed('rooms', {}, summaries);
backend.keyed('spaces', {}, [
  {
    roomId: '!harbor:example.org',
    children: [{ roomId: '!dock:example.org', via: ['example.org'], suggested: false, ts: 1 }],
  },
]);
backend.keyed('typingRooms', {}, []);
const incoming = backend.value('incomingCalls', {}, []);
backend.value('notifications', {}, null);
backend.value('readElsewhere', {}, null);
backend.value('verification', {}, null);
backend.value('inView', {}, true);
backend.value('devices', {}, { devices: [], status: 'ready' });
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
backend.value('ownPresence', {}, { presence: 'online', disabled: false, untold: false });
backend.value(
  'searchIndex',
  {},
  {
    roomsKnown: true,
    enabled: false,
    settled: true,
    rooms: [],
    stamp: { revision: 1, session: 'harness' },
    withheld: 0,
  }
);
backend.value('recentEmoji', {}, { reaction: [], message: [] });
backend.onStream('accountData', (_params, _account, on) => new ValueFixture(on, null));
backend.onStream('presence', (_params, _account, on) => new KeyedFixture(on, 'userId', []));
backend.onStream('typing', (_params, _account, on) => new ValueFixture(on, []));
backend.onStream('replacedPeople', (_params, _account, on) => new ValueFixture(on, []));
backend.onStream('heldHistory', (_params, _account, on) => new ValueFixture(on, []));
backend.onStream('readers', (_params, _account, on) => new ValueFixture(on, []));
backend.onStream('mentionRecency', (_params, _account, on) => new ValueFixture(on, []));
backend.onStream('room', ({ roomId }, _account, on) => {
  const summary = rooms.get(roomId);
  if (!summary) return undefined;
  const details = roomDetails(summary, { powerLevels: { users: { [ME]: 100 } } });
  // The message of the call's room is pinned.
  if (roomId === VOICE) details.pinnedEventIds = [`$${VOICE}-1`];
  return new ValueFixture(on, details);
});
summaries.forEach(({ roomId, name }) => {
  backend.keyed('members', { roomId }, [
    member({ userId: ME, displayName: 'Me' }),
    member({ userId: FRIEND, displayName: 'Friend' }),
  ]);
  backend.keyed('threads', { roomId }, []);
  backend.keyed('roomState', { roomId, type: StateEvent.PowerLevelTags }, []);
  const welcome = eventItem({
    id: `${roomId}-1`,
    eventId: `$${roomId}-1`,
    sender: FRIEND,
    body: textBody(`Welcome to ${name}`),
  });
  const shown = { roomId, showHidden: false };
  backend.list('timeline', { ...shown, focus: { t: 'live' } }, [welcome]);
  if (roomId === VOICE) backend.list('timeline', { ...shown, focus: { t: 'pinned' } }, [welcome]);
});

// The driver of a call, as far as the app needs one: it lets the widget
// start, and takes the membership the widget sends, which connects the call.
const answers = (message: Record<string, unknown>): CallUpdate => ({
  t: 'toWidget',
  message: JSON.stringify(message),
});
let driver: ValueFixture<'call'> | undefined;
backend.onStream('call', (_params, _account, on) => {
  driver = new ValueFixture<'call'>(on, { t: 'started', callId: 'call-1' });
  return driver;
});
backend.handle('call.fromWidget', async ({ message }) => {
  const request = JSON.parse(message) as Record<string, unknown>;
  if (request.api === 'fromWidget' && request.action === 'content_loaded') {
    driver?.set(
      answers({
        api: 'toWidget',
        widgetId: request.widgetId,
        requestId: 'driver-1',
        action: 'notify_capabilities',
        data: {},
      })
    );
  } else if (request.api === 'fromWidget') {
    driver?.set(answers({ ...request, response: {} }));
  }
  return null;
});
backend.handle('call.transports', async () => ({ transports: [], livekit: true }));
backend.handle('timeline.paginate', async () => ({ reachedEnd: true }));
backend.handle('threads.more', async () => ({ reachedEnd: true }));
backend.handle('room.via', async () => ['example.org']);
// Told to the backend, which has nothing to do with it here.
backend.handle('accounts.setActive', async () => null);
backend.handle('notifications.setRules', async () => null);
backend.handle('notifications.inFront', async () => null);
backend.handle('presence.inUse', async () => null);
backend.handle('search.setIndexing', async () => null);
backend.handle('search.suggest', async () => ({
  items: [],
  stamp: { revision: 1, session: 'mock' },
}));
backend.handle('room.warm', async () => null);
backend.handle('room.prepareToEncrypt', async () => false);
backend.handle('room.loadDeparted', async () => null);
backend.handle('timeline.markRead', async () => null);
backend.handle('notifications.list', async () => ({ notifications: [] }));
backend.handle('notifications.local', async () => []);
backend.handle('raw.request', async ({ path }) =>
  path.endsWith('/publicRooms') ? { chunk: [], total_room_count_estimate: 0 } : {}
);

const config: ClientConfig = {
  homeserverList: ['example.org'],
  hashRouter: { enabled: true, basename: '/' },
};

function Pages() {
  const screenSize = useScreenSize();
  // Made once, as in the app: at another width the same pages stay.
  const [router] = useState(() => createRouter(config, screenSize, backend.app));
  useEffect(() => () => router.dispose(), [router]);
  return (
    <ScreenSizeProvider value={screenSize}>
      <RouterProvider router={router} />
    </ScreenSizeProvider>
  );
}

const api = {
  /** The system's Back of the Android app: whether the page took it. */
  systemBack: () => handleAndroidBack(),
  /** Someone else calls, over whatever is open, or gives up. */
  ring: (calling: boolean) =>
    incoming.set(
      calling
        ? [
            {
              roomId: '!lounge:example.org',
              sender: FRIEND,
              callerDevice: 'FRIEND',
              generation: 1,
              notification: '$ring',
              expiresTs: Date.now() + 60_000,
            },
          ]
        : []
    ),
  /** The account joins the space it was shown the way in to. */
  joinSpace: (roomId: string) => {
    backend.keyed('members', { roomId }, [member({ userId: ME, displayName: 'Me' })]);
    backend.keyed('roomState', { roomId, type: StateEvent.PowerLevelTags }, []);
    rooms.upsert(roomSummary({ roomId, name: 'Joined Later', isSpace: true }));
  },
};
declare global {
  interface Window {
    clientPages: typeof api;
  }
}
window.clientPages = api;
exposeMockBackend(backend);

const portal = document.getElementById('portalContainer') ?? undefined;
const banner = new URLSearchParams(window.location.search).has('banner');

// The router reads the accounts as it is made, so they are there before it is,
// as the app's loader sees to.
while (backend.app.accounts.all().length === 0) {
  // eslint-disable-next-line no-await-in-loop
  await new Promise((resolve) => {
    setTimeout(resolve, 5);
  });
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <TooltipContainerProvider value={portal}>
    <PopOutContainerProvider value={portal}>
      <OverlayContainerProvider value={portal}>
        <ClientConfigProvider value={config}>
          <MockBackendProvider backend={backend}>
            <Provider store={getDefaultStore()}>
              {banner && <TopBanner variant="Critical">Connection Lost!</TopBanner>}
              <BelowTopBanner>
                <Pages />
              </BelowTopBanner>
            </Provider>
          </MockBackendProvider>
        </ClientConfigProvider>
      </OverlayContainerProvider>
    </PopOutContainerProvider>
  </TooltipContainerProvider>
);
