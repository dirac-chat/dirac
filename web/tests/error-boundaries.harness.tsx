import React, { Suspense, useState } from 'react';
import { useAtomValue } from 'jotai';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, RouterProvider, createMemoryRouter, useNavigate } from 'react-router-dom';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { LightTheme } from '../src/app/hooks/useTheme';
import { DrawerOrModal } from '../src/app/components/drawer/DrawerOrModal';
import {
  FeatureErrorBoundary,
  PanelErrorBoundary,
  RouteErrorScreen,
  TimelineEventErrorBoundary,
} from '../src/app/components/error-boundary';
import { LazyPartBoundary, lazyPart } from '../src/app/components/lazy-part';
import { noticesAtom } from '../src/app/state/notices';

document.body.classList.add(configClass, varsClass);
document.documentElement.classList.add(LightTheme.id);

type BombProps = { explode: boolean; thrown?: unknown; children: React.ReactNode };
function Bomb({ explode, thrown = new Error('Harness explosion'), children }: BombProps) {
  // eslint-disable-next-line @typescript-eslint/no-throw-literal
  if (explode) throw thrown;
  // eslint-disable-next-line react/jsx-no-useless-fragment
  return <>{children}</>;
}

function Panels() {
  const navigate = useNavigate();
  const [breakPanel, setBreakPanel] = useState<false | 'error' | 'null'>(false);
  const [breakInline, setBreakInline] = useState(false);
  const [breakFeature, setBreakFeature] = useState(false);
  return (
    <section>
      <button type="button" onClick={() => setBreakPanel('error')}>
        Break panel
      </button>
      <button type="button" onClick={() => setBreakPanel('null')}>
        Throw null
      </button>
      <button type="button" onClick={() => setBreakFeature((v) => !v)}>
        Toggle feature
      </button>
      <button type="button" onClick={() => setBreakPanel(false)}>
        Fix panel
      </button>
      <button type="button" onClick={() => setBreakInline((v) => !v)}>
        Toggle inline
      </button>
      <button type="button" onClick={() => navigate('/elsewhere')}>
        Navigate
      </button>
      <span>Sibling survives</span>
      <div style={{ height: 240, display: 'flex' }}>
        <PanelErrorBoundary label="Test panel">
          <Bomb explode={!!breakPanel} thrown={breakPanel === 'null' ? null : undefined}>
            <span>Panel content</span>
          </Bomb>
        </PanelErrorBoundary>
      </div>
      <PanelErrorBoundary label="Test header" variant="inline">
        <Bomb explode={breakInline}>
          <span>Inline content</span>
        </Bomb>
      </PanelErrorBoundary>
      <FeatureErrorBoundary label="Test feature">
        <Bomb explode={breakFeature}>
          <span>Feature content</span>
        </Bomb>
      </FeatureErrorBoundary>
    </section>
  );
}

function Dialogs() {
  const [textOnly, setTextOnly] = useState(false);
  const [crashing, setCrashing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [closeCount, setCloseCount] = useState(0);
  return (
    <section>
      <button type="button" onClick={() => setTextOnly(true)}>
        Open text-only dialog
      </button>
      <button type="button" onClick={() => setCrashing(true)}>
        Open crashing dialog
      </button>
      <button type="button" onClick={() => setBusy(true)}>
        Open busy dialog
      </button>
      <output data-testid="crashing-state">{crashing ? 'open' : 'closed'}</output>
      <output data-testid="close-count">{closeCount}</output>
      {textOnly && (
        <DrawerOrModal open requestClose={() => setTextOnly(false)} scope="text-only">
          <p>Only text in here</p>
        </DrawerOrModal>
      )}
      {crashing && (
        <DrawerOrModal
          open
          requestClose={() => {
            setCloseCount((n) => n + 1);
            setCrashing(false);
          }}
          scope="crashing"
          label="Crash test"
        >
          <Bomb explode>
            <p>Never shown</p>
          </Bomb>
        </DrawerOrModal>
      )}
      {busy && (
        <DrawerOrModal open requestClose={() => setBusy(false)} scope="busy">
          <button type="button" disabled>
            Cancel
          </button>
          <button type="button" disabled>
            Confirm
          </button>
        </DrawerOrModal>
      )}
    </section>
  );
}

function Timeline() {
  return (
    <section>
      {['First event', 'Broken event', 'Last event'].map((text) => (
        <TimelineEventErrorBoundary key={text} eventType="m.room.message">
          <Bomb explode={text === 'Broken event'}>
            <p>{text}</p>
          </Bomb>
        </TimelineEventErrorBoundary>
      ))}
    </section>
  );
}

function RouteBomb() {
  const [explode, setExplode] = useState(false);
  return (
    <button type="button" onClick={() => setExplode(true)}>
      Break route
      <Bomb explode={explode}>{null}</Bomb>
    </button>
  );
}

// The suite fails this chunk's requests while it is "offline".
const LazyPartTarget = lazyPart<{ text: string }>(() =>
  import('./support/lazyPartTarget').then((module) => module.LazyPartTarget)
);
const LazyPanelTarget = lazyPart<{ text: string }>(() =>
  import('./support/lazyPartTarget').then((module) => module.LazyPartTarget)
);

function LazyParts() {
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState(false);
  const notices = useAtomValue(noticesAtom);
  return (
    <section>
      <button type="button" onClick={() => setOpen((value) => !value)}>
        Toggle lazy part
      </button>
      <button type="button" onClick={() => setPanel(true)}>
        Open lazy panel
      </button>
      <output data-testid="lazy-open">{open ? 'open' : 'closed'}</output>
      <span>Beside the lazy part</span>
      {open && (
        <LazyPartBoundary label="The test part" onFailed={() => setOpen(false)}>
          <Suspense fallback={null}>
            <LazyPartTarget text="Lazy part content" />
          </Suspense>
        </LazyPartBoundary>
      )}
      {panel && (
        <div style={{ height: 240, display: 'flex' }}>
          <LazyPartBoundary label="The test panel" show="message" onClose={() => setPanel(false)}>
            <Suspense fallback={null}>
              <LazyPanelTarget text="Lazy panel content" />
            </Suspense>
          </LazyPartBoundary>
        </div>
      )}
      <ul data-testid="notices">
        {notices.map((notice) => (
          <li key={notice.id}>{notice.message}</li>
        ))}
      </ul>
    </section>
  );
}

const routeRouter = createMemoryRouter([
  { path: '/', element: <RouteBomb />, errorElement: <RouteErrorScreen /> },
]);

createRoot(document.getElementById('root')!).render(
  <ScreenSizeProvider value={ScreenSize.Desktop}>
    <MemoryRouter initialEntries={['/home']}>
      <Panels />
      <Dialogs />
      <Timeline />
      <LazyParts />
    </MemoryRouter>
    <div data-testid="route-area" style={{ height: 320, display: 'flex' }}>
      <RouterProvider router={routeRouter} />
    </div>
  </ScreenSizeProvider>
);
