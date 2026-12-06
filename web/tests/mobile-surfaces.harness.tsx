import React, { useState } from 'react';
import FocusTrap from 'focus-trap-react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, HashRouter, MemoryRouter, useLocation } from 'react-router-dom';
import { Provider, useSetAtom } from 'jotai';
import {
  Box,
  Button,
  Dialog,
  Input,
  Menu,
  Text,
  configClass,
  varsClass,
  OverlayContainerProvider,
} from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import { CapabilitiesProvider } from '../src/app/hooks/useCapabilities';
import { useOpenCreateRoomModal } from '../src/app/state/hooks/createRoomModal';
import { useOpenCreateSpaceModal } from '../src/app/state/hooks/createSpaceModal';
import { CreateRoomModalRenderer } from '../src/app/features/create-room/CreateRoomModal';
import { CreateSpaceModalRenderer } from '../src/app/features/create-space/CreateSpaceModal';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { Drawer } from '../src/app/components/drawer/Drawer';
import { DrawerOrModal } from '../src/app/components/drawer/DrawerOrModal';
import { SettingsModal } from '../src/app/components/SettingsModal';
import { RoomTopicViewer } from '../src/app/components/room-topic-viewer';
import { JoinAddressPrompt } from '../src/app/components/join-address-prompt';
import { Search } from '../src/app/features/search';
import { AddServer } from '../src/app/pages/client/explore/Explore';
import { PWAInstallPrompt } from '../src/app/components/pwa-install/PWAInstallPrompt';
import { pwaInstallAtom, BeforeInstallPromptEvent } from '../src/app/state/pwaInstall';
import { MessageSourceCodeItem, MessageReportItem } from '../src/app/features/room/message/Message';
import { MessageViewerRenderer } from '../src/app/features/room/message/MessageViewerRenderer';
import { MobileActionMenu } from '../src/app/components/mobile-action-menu/MobileActionMenu';
import { FullScreenView } from '../src/app/components/FullScreenView';
import { UiaQuestionOverlay } from '../src/app/components/uia/UiaQuestionOverlay';
import { UiaStep } from '../src/app/components/uia/UiaStep';
import type { UiaQuestion } from '../src/app/components/uia/useUia';
import { AuthServerProvider } from '../src/app/hooks/useAuthServer';
import { ResetPasswordComplete } from '../src/app/pages/auth/reset-password/PasswordResetForm';
import { AttachmentViewerOverlay } from '../src/app/components/attachment-viewer/AttachmentViewerOverlay';
import { SharePicker } from '../src/app/features/share/SharePicker';
import { EmojiBoard } from '../src/app/components/emoji-board/EmojiBoard';
import { ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import {
  MockBackend,
  MockBackendProvider,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import type { EventItem } from '../src/backend/protocol.gen';
import { RawEvent, eventItem, roomSummary, textBody } from './support/fixtures';
import { AccountDataEvent } from '../src/types/matrix/accountData';

function PasswordQuestion({ onClose }: { onClose: () => void }) {
  const question: UiaQuestion = {
    ask: { flows: [['m.login.password']], completed: [], params: {}, fallback: {} },
    round: 1,
    stage: { stage: 'm.login.password', step: 1, steps: 1 },
    busy: false,
    answer: () => onClose(),
  };
  return (
    <UiaQuestionOverlay question={question}>
      <UiaStep question={question} action="continues" />
    </UiaQuestionOverlay>
  );
}

document.body.classList.add(configClass, varsClass);
const mobile = new URLSearchParams(window.location.search).get('mobile') !== 'false';
const roomId = '!room:example.org';
const backend = new MockBackend({ account: '@me:example.org' });
backend.keyed('rooms', {}, [roomSummary({ roomId, name: 'Test room' })]);
// The emoji board reads the account's packs; this account has none.
backend.value('accountData', { type: AccountDataEvent.PoniesUserEmotes }, null);
backend.value('accountData', { type: AccountDataEvent.PoniesEmoteRooms }, null);
// Its recent emoji, which this account has none of yet.
backend.value('recentEmoji', {}, { reaction: [], message: [] });
// Once the board has opened, the sweep of pack pictures reads the packs of
// the rooms the homeserver lists for the account: this room has none.
backend.handle('room.getStates', async ({ roomIds }) =>
  roomIds.map((id) => ({ roomId: id, events: [] }))
);
const item = eventItem({
  id: 'item-1',
  eventId: '$message',
  sender: '@other:example.org',
  body: textBody('Original message'),
}) as EventItem;
// The event as the homeserver serves it, which View Source shows. It differs
// from the timeline item in its field names and its timestamp.
const served = (eventId: string): RawEvent => ({
  event_id: eventId,
  room_id: roomId,
  sender: '@other:example.org',
  type: 'm.room.message',
  origin_server_ts: 1_600_000_000_000,
  content: { msgtype: 'm.text', body: 'Original message' },
});
backend.handle('event.raw', async (params): Promise<RawEvent> => served(params.eventId));
// View Source also asks the homeserver for the event as it was sent.
const eventPath = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/event/`;
// Reporting goes to the homeserver as a raw request, recorded here.
const reports: unknown[] = [];
backend.handle('raw.request', async (request) => {
  if (request.method === 'GET' && request.path === '/_matrix/client/v3/joined_rooms') {
    return { joined_rooms: [roomId] };
  }
  if (request.method === 'GET' && request.path.startsWith(eventPath)) {
    return served(decodeURIComponent(request.path.slice(eventPath.length)));
  }
  // The pack sweep reads the user's own pack from the homeserver.
  if (request.method === 'GET' && request.path.endsWith('/account_data/im.ponies.user_emotes')) {
    return {};
  }
  if (request.method !== 'POST' || !request.path.includes('/report/')) {
    throw backend.unsupported(`raw.request ${request.method} ${request.path}`);
  }
  reports.push(request);
  return {};
});
exposeMockBackend(backend);
Object.assign(window, { mobileSurfaceTests: { reports } });

function StackHarness() {
  const [child, setChild] = useState(false);
  const [grandchild, setGrandchild] = useState(false);
  const [parent, setParent] = useState(true);
  const mode = new URLSearchParams(window.location.search).get('stack');
  const content = (
    <Box direction="Column">
      <Input aria-label="Child input" />
      {mode === 'emoji' && <EmojiBoard requestClose={() => setChild(false)} />}
      <Button onClick={() => setGrandchild(true)}>Open grandchild</Button>
      {grandchild && (
        <FullScreenView
          title="Grandchild page"
          scope="stack-grandchild"
          requestClose={() => setGrandchild(false)}
        >
          <Input aria-label="Grandchild input" />
        </FullScreenView>
      )}
      <Button onClick={() => setChild(false)}>Close child</Button>
    </Box>
  );
  let childView = (
    <Drawer open scope="stack-child" label="Child drawer" requestClose={() => setChild(false)}>
      {content}
    </Drawer>
  );
  if (mode === 'attachment')
    childView = (
      <AttachmentViewerOverlay open requestClose={() => setChild(false)}>
        {content}
      </AttachmentViewerOverlay>
    );
  if (mode === 'fullscreen')
    childView = (
      <FullScreenView title="Child page" scope="stack-child" requestClose={() => setChild(false)}>
        {content}
      </FullScreenView>
    );
  return (
    <>
      {parent && (
        <MobileActionMenu open requestClose={() => setParent(false)}>
          <FocusTrap
            focusTrapOptions={{ initialFocus: false, onDeactivate: () => setParent(false) }}
          >
            <Box direction="Column">
              <Text>Parent drawer content</Text>
              <Input aria-label="Parent input" />
              <Button onClick={() => setChild(true)}>Open child</Button>
              {child && childView}
            </Box>
          </FocusTrap>
        </MobileActionMenu>
      )}
      {!parent && <Text>Stack closed</Text>}
    </>
  );
}

function Harness() {
  const openCreateRoom = useOpenCreateRoomModal();
  const openCreateSpace = useOpenCreateSpaceModal();
  const [surface, setSurface] = useState('');
  const [nested, setNested] = useState(false);
  const [openedAddress, setOpenedAddress] = useState('');
  const setPWA = useSetAtom(pwaInstallAtom);
  const location = useLocation();
  const close = () => setSurface('');
  const messageMenu = (
    <Menu>
      <MessageSourceCodeItem roomId={roomId} item={item} onClose={close} />
      <MessageReportItem roomId={roomId} item={item} onClose={close} />
    </Menu>
  );

  return (
    <>
      <Box direction="Column" gap="200">
        {['search', 'join', 'topic', 'menu', 'settings', 'uia', 'reset-complete', 'share'].map(
          (name) => (
            <Button key={name} onClick={() => setSurface(name)}>
              {name}
            </Button>
          )
        )}
        <Button onClick={() => openCreateRoom()}>create-room</Button>
        <Button onClick={() => openCreateSpace()}>create-space</Button>
        <AddServer />
        <Button
          onClick={() =>
            setPWA({
              visible: true,
              deferredPrompt: {
                prompt: async () => ({ outcome: 'accepted' }),
              } as BeforeInstallPromptEvent,
            })
          }
        >
          pwa
        </Button>
        <Text data-testid="address">{openedAddress}</Text>
        <Text data-testid="location">{location.pathname}</Text>
      </Box>
      {surface === 'uia' && <PasswordQuestion onClose={close} />}
      {surface === 'reset-complete' && (
        <AuthServerProvider value="test">
          <ResetPasswordComplete email="me@test" />
        </AuthServerProvider>
      )}
      {surface === 'share' && (
        <SharePicker
          share={{ files: [], text: 'Test share' }}
          requestClose={close}
          onSelectRoom={() => undefined}
        />
      )}
      {surface === 'search' && <Search requestClose={close} />}
      {surface === 'join' && (
        <JoinAddressPrompt
          onCancel={close}
          onOpen={(address) => {
            setOpenedAddress(address);
            close();
          }}
        />
      )}
      {surface === 'topic' && (
        <DrawerOrModal open desktopContent scope="test-topic" requestClose={close}>
          <RoomTopicViewer
            name="Test topic"
            topic={`${'Long topic line\n'.repeat(100)}Topic end`}
            requestClose={close}
          />
        </DrawerOrModal>
      )}
      {surface === 'menu' &&
        (mobile ? (
          <Drawer open scope="test-menu" requestClose={close}>
            {messageMenu}
          </Drawer>
        ) : (
          messageMenu
        ))}
      {surface === 'settings' && (
        <SettingsModal requestClose={close}>
          <Box direction="Column">
            <Button onClick={() => setNested(true)}>Open nested confirmation</Button>
            {nested && (
              <DrawerOrModal
                open
                desktopContent
                scope="test-nested"
                requestClose={() => setNested(false)}
              >
                <Dialog>
                  <Box direction="Column">
                    <Input aria-label="Nested input" />
                    <Button onClick={() => setNested(false)}>Close nested</Button>
                  </Box>
                </Dialog>
              </DrawerOrModal>
            )}
          </Box>
        </SettingsModal>
      )}
      <CreateRoomModalRenderer />
      <CreateSpaceModalRenderer />
      <MessageViewerRenderer />
      <PWAInstallPrompt />
    </>
  );
}

const router = new URLSearchParams(window.location.search).get('router');
let Router = MemoryRouter;
if (router === 'browser') Router = BrowserRouter;
if (router === 'hash') Router = HashRouter;
createRoot(document.getElementById('root')!).render(
  <Provider>
    <Router>
      <MockBackendProvider backend={backend} media={fixtureMediaClient(backend.account)}>
        <ClientConfigProvider value={{}}>
          <CapabilitiesProvider value={{}}>
            <ScreenSizeProvider value={mobile ? ScreenSize.Mobile : ScreenSize.Desktop}>
              <OverlayContainerProvider
                value={document.getElementById('portalContainer') ?? undefined}
              >
                {new URLSearchParams(window.location.search).has('stack') ? (
                  <StackHarness />
                ) : (
                  <Harness />
                )}
              </OverlayContainerProvider>
            </ScreenSizeProvider>
          </CapabilitiesProvider>
        </ClientConfigProvider>
      </MockBackendProvider>
    </Router>
  </Provider>
);
