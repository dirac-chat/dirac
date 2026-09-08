import React, { useState } from 'react';
import FocusTrap from 'focus-trap-react';
import { createRoot } from 'react-dom/client';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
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
import { MatrixClientProvider } from '../src/app/hooks/useMatrixClient';
import { CapabilitiesProvider } from '../src/app/hooks/useCapabilities';
import { useOpenCreateRoomModal } from '../src/app/state/hooks/createRoomModal';
import { useOpenCreateSpaceModal } from '../src/app/state/hooks/createSpaceModal';
import { CreateRoomModalRenderer } from '../src/app/features/create-room/CreateRoomModal';
import { CreateSpaceModalRenderer } from '../src/app/features/create-space/CreateSpaceModal';
import { AddExistingModal } from '../src/app/features/add-existing/AddExisting';
import { EnableVerification } from '../src/app/features/settings/devices/Verification';
import { SpecVersionsProvider } from '../src/app/hooks/useSpecVersions';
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
import { UIAFlowOverlay } from '../src/app/components/UIAFlowOverlay';
import { PasswordStage } from '../src/app/components/uia-stages/PasswordStage';
import { AuthServerProvider } from '../src/app/hooks/useAuthServer';
import { ResetPasswordComplete } from '../src/app/pages/auth/reset-password/PasswordResetForm';
import { AttachmentViewerOverlay } from '../src/app/components/attachment-viewer/AttachmentViewerOverlay';
import { SharePicker } from '../src/app/features/share/SharePicker';
import { EmojiBoard } from '../src/app/components/emoji-board/EmojiBoard';

document.body.classList.add(configClass, varsClass);
const mobile = new URLSearchParams(window.location.search).get('mobile') !== 'false';
const mx = createClient({ baseUrl: 'https://example.invalid', userId: '@me:test' });
const room = new Room('!room:test', mx, '@me:test');
const event = new MatrixEvent({
  event_id: '$message',
  room_id: room.roomId,
  sender: '@other:test',
  type: 'm.room.message',
  content: { msgtype: 'm.text', body: 'Original message' },
});
const reports: unknown[] = [];
mx.reportEvent = async (...args) => {
  reports.push(args);
  return {};
};
Object.assign(window, { mobileSurfaceTests: { reports } });

function StackHarness() {
  const [child, setChild] = useState(false);
  const [grandchild, setGrandchild] = useState(false);
  const [parent, setParent] = useState(true);
  const mode = new URLSearchParams(window.location.search).get('stack');
  const content = (
    <Box direction="Column">
      <Input aria-label="Child input" />
      {mode === 'emoji' && <EmojiBoard imagePackRooms={[]} requestClose={() => setChild(false)} />}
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
      <MessageSourceCodeItem room={room} mEvent={event} onClose={close} />
      <MessageReportItem room={room} mEvent={event} onClose={close} />
    </Menu>
  );

  return (
    <>
      <Box direction="Column" gap="200">
        {[
          'search',
          'join',
          'topic',
          'menu',
          'settings',
          'existing',
          'uia',
          'reset-complete',
          'share',
        ].map((name) => (
          <Button key={name} onClick={() => setSurface(name)}>
            {name}
          </Button>
        ))}
        <Button onClick={() => openCreateRoom()}>create-room</Button>
        <Button onClick={() => openCreateSpace()}>create-space</Button>
        <EnableVerification visible />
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
      {surface === 'uia' && (
        <UIAFlowOverlay currentStep={1} stepCount={2} onCancel={close}>
          <PasswordStage
            userId="@me:test"
            stageData={{ type: 'm.login.password' }}
            submitAuthDict={() => undefined}
            onCancel={close}
          />
        </UIAFlowOverlay>
      )}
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
      {surface === 'existing' && <AddExistingModal parentId="!parent:test" requestClose={close} />}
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
      <MatrixClientProvider value={mx}>
        <CapabilitiesProvider value={{}}>
          <SpecVersionsProvider value={{ versions: ['v1.11'], unstable_features: {} }}>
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
          </SpecVersionsProvider>
        </CapabilitiesProvider>
      </MatrixClientProvider>
    </Router>
  </Provider>
);
