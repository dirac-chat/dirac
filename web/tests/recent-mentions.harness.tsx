// Real menu, settings, focus trap and mobile drawer; synthetic room, no account/network.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import FocusTrap from 'focus-trap-react';
import { createClient, Room } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { Provider } from 'jotai';
import { configClass, varsClass, OverlayContainerProvider } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import { MatrixClientProvider } from '../src/app/hooks/useMatrixClient';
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

import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
const hiddenMedia = makeHiddenMediaAtom('@me:test');
const mobile = new URLSearchParams(location.search).has('mobile');
const mx = createClient({ baseUrl: 'https://example.invalid', userId: '@me:test' });
const room = new Room('!mentions:test', mx, '@me:test');
document.body.classList.add(configClass, varsClass, ...LightTheme.classNames);
function Harness() {
  const [anchor, setAnchor] = useState<DOMRect>();
  return (
    <>
      <button onClick={(event) => setAnchor(event.currentTarget.getBoundingClientRect())}>
        Open mentions
      </button>
      <button style={{ position: 'fixed', bottom: 0, left: 0 }}>Outside</button>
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
              isKeyForward: (event) => event.key === 'ArrowDown',
              isKeyBackward: (event) => event.key === 'ArrowUp',
            }}
          >
            <RoomMentionsMenu room={room} requestClose={() => setAnchor(undefined)} />
          </FocusTrap>
        }
      />
    </>
  );
}
createRoot(document.getElementById('root')!).render(
  <Provider>
    <MemoryRouter>
      <MatrixClientProvider value={mx}>
        <SpecVersionsProvider value={{ versions: ['v1.11'], unstable_features: {} }}>
          <PowerLevelsContextProvider value={{}}>
            <ThemeContextProvider value={LightTheme}>
              <ScreenSizeProvider value={mobile ? ScreenSize.Mobile : ScreenSize.Desktop}>
                <OverlayContainerProvider value={document.getElementById('portalContainer')!}>
                  <HiddenMediaProvider value={hiddenMedia}>
                    <Harness />
                  </HiddenMediaProvider>
                </OverlayContainerProvider>
              </ScreenSizeProvider>
            </ThemeContextProvider>
          </PowerLevelsContextProvider>
        </SpecVersionsProvider>
      </MatrixClientProvider>
    </MemoryRouter>
  </Provider>
);
