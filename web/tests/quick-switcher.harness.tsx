// The room search on its own, as a host opens it that takes the pick itself (a
// share), over the main view's invented world. `?theme=` is `dark` or `light`.
// With `?other=1` the page's room lists belong to another account than the one
// searched. With `?late=1` the rooms come only once the suite lets them. With
// `?existing=1` it is the list of rooms to add to a space instead.

import React, { ReactNode, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { Provider as JotaiProvider } from 'jotai';
import { OverlayContainerProvider, Text, configClass, varsClass } from 'folds';
import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import '../src/index.css';
import '../src/colors.css';
import { AddExistingModal } from '../src/app/features/add-existing';
import { Search } from '../src/app/features/search';
import { ScreenSizeProvider, useScreenSize } from '../src/app/hooks/useScreenSize';
import { ThemeKind, getTheme } from '../src/app/hooks/useTheme';
import { useBindAtoms } from '../src/app/state/hooks/useBindAtoms';
import { useRetainStream } from '../src/backend/hooks';
import { MockBackendProvider, exposeMockBackend, fixtureMediaClient } from './support/mockBackend';
import { World, controlOf } from './support/world';
import { themeValue } from './support/themeProbe';

const params = new URLSearchParams(window.location.search);
document.body.classList.add(configClass, varsClass);
document.documentElement.classList.add(
  getTheme(undefined, params.get('theme') === 'light' ? ThemeKind.Light : ThemeKind.Dark).id
);

const world = new World();
const rooms = world.backend.fixture('rooms', {});
if (params.has('late')) rooms?.gap();
exposeMockBackend(world.backend);

type Shown = {
  placeholder?: string;
  maxHeight?: number;
  history?: boolean;
  /** Something of the host's above the search. */
  header?: boolean;
  /** The host takes the pick itself. */
  picks?: boolean;
};
let shown: Shown | undefined;
const listeners = new Set<() => void>();
const publish = (next: Shown | undefined) => {
  shown = next;
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const told: unknown[][] = [];

function BindLists({ children }: { children: ReactNode }) {
  useBindAtoms();
  return <>{children}</>;
}
/** Holds another account's spaces, as the rail does. */
function HoldSpaces({ children }: { children: ReactNode }) {
  useRetainStream('spaces', {}, world.backend.account);
  return <>{children}</>;
}

function Harness() {
  const screenSize = useScreenSize();
  const props = useSyncExternalStore(subscribe, () => shown);
  if (params.has('existing')) {
    return (
      <ScreenSizeProvider value={screenSize}>
        {props && (
          <AddExistingModal parentId="!guild:example.org" requestClose={() => publish(undefined)} />
        )}
      </ScreenSizeProvider>
    );
  }
  return (
    <ScreenSizeProvider value={screenSize}>
      {props && (
        <Search
          requestClose={() => {
            told.push(['requestClose']);
            publish(undefined);
          }}
          onSelectRoom={
            props.picks
              ? (roomId, isSpace) => {
                  told.push(['onSelectRoom', roomId, isSpace]);
                }
              : undefined
          }
          header={props.header && <Text>What is shared</Text>}
          placeholder={props.placeholder}
          maxHeight={props.maxHeight}
          history={props.history}
        />
      )}
    </ScreenSizeProvider>
  );
}

const api = {
  themeValue,
  show: (props: Shown = {}) => publish(props),
  told: () => told,
  /** Lets the rooms come. */
  arrive: () => rooms?.resume(),
  /** How many streams of a room's details are open. */
  opened: (roomId: string) => world.backend.fixture('room', { roomId })?.open ?? 0,
  world: controlOf(world),
};
declare global {
  interface Window {
    quickSwitcher: typeof api;
  }
}
window.quickSwitcher = api;

const Lists = params.has('other') ? HoldSpaces : BindLists;
createRoot(document.getElementById('root')!).render(
  <JotaiProvider>
    <MemoryRouter>
      <MockBackendProvider
        backend={world.backend}
        media={fixtureMediaClient(world.backend.account)}
      >
        <OverlayContainerProvider value={document.getElementById('portalContainer') ?? undefined}>
          <Lists>
            <Harness />
          </Lists>
        </OverlayContainerProvider>
      </MockBackendProvider>
    </MemoryRouter>
  </JotaiProvider>
);
