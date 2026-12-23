// The parts every page is built from, in the app's own layout and with its
// stylesheets in the app's order. `?view=` is what the page shows (`frame`,
// `routed`, `parts`, `base` or `modals`), `?theme=` is `dark` or `light`; the
// layout follows the width of the window, and the platform the user agent, as
// in the app. `?filled` gives the list and the page of the frame a text field
// each, and the page enough to scroll.

import React, {
  ReactNode,
  RefObject,
  createRef,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import { Provider } from 'jotai';
import { MemoryRouter, RouterProvider, createHashRouter, useNavigate } from 'react-router-dom';
import { Box, Modal, Scroll, Text, configClass, varsClass } from 'folds';
import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import '../src/index.css';
import '../src/colors.css';
import {
  Page,
  PageContent,
  PageContentCenter,
  PageHeader,
  PageHero,
  PageHeroEmpty,
  PageHeroSection,
  PageNav,
  PageNavContent,
  PageNavHeader,
  PageRoot,
} from '../src/app/components/page';
import {
  ScreenSize,
  ScreenSizeProvider,
  useScreenSize,
  useScreenSizeContext,
} from '../src/app/hooks/useScreenSize';
import { ThemeKind, getTheme } from '../src/app/hooks/useTheme';
import { ClientLayout } from '../src/app/pages/client/ClientLayout';
import { ModalFullScreen, ModalWide } from '../src/app/styles/Modal.css';
import { BackgroundDotPattern } from '../src/app/styles/Patterns.css';
import { useSetMobileNavOpen } from '../src/app/state/mobileNav';
import { MockBackend, MockBackendProvider } from './support/mockBackend';
import { themeValue } from './support/themeProbe';

const params = new URLSearchParams(window.location.search);
document.body.classList.add(configClass, varsClass);
document.documentElement.classList.add(
  getTheme(undefined, params.get('theme') === 'light' ? ThemeKind.Light : ThemeKind.Dark).id
);
if (/Android/i.test(window.navigator.userAgent)) document.body.dataset.platform = 'android';

// The layout asks which spaces the account is in: none.
const backend = new MockBackend({ account: '@me:example.org' });
backend.keyed('rooms', {}, []);

type Part = 'nav' | 'page';
const refs = {
  Page: createRef<HTMLDivElement>(),
  PageContent: createRef<HTMLDivElement>(),
  PageContentCenter: createRef<HTMLDivElement>(),
  PageHeroSection: createRef<HTMLDivElement>(),
};
let go: (path: string) => void = () => undefined;
let crash: (part: Part | undefined) => void = () => undefined;
let openNav: (open: boolean) => void = () => undefined;
let showPage: (shown: boolean) => void = () => undefined;
const mounts = { nav: 0, page: 0 };
const api = {
  themeValue,
  mounts,
  go: (path: string) => go(path),
  /** The part of the frame that throws from now on, or none. */
  crash: (part: Part | undefined) => crash(part),
  openNav: (open: boolean) => openNav(open),
  showPage: (shown: boolean) => showPage(shown),
  /** The test id of what each part's ref was given. */
  refs: () =>
    Object.fromEntries(
      Object.entries(refs).map(([name, ref]) => [name, ref.current?.dataset.testid])
    ),
};
declare global {
  interface Window {
    pageParts: typeof api;
  }
}
window.pageParts = api;

function Mounted({ part, crashed }: { part: Part; crashed: boolean }) {
  useEffect(() => {
    mounts[part] += 1;
  }, [part]);
  if (crashed) throw new Error(`The ${part} crashed for the test`);
  return null;
}

/** Marks what the ref was given, for the suite to find. */
function Mark({ scrollRef }: { scrollRef: RefObject<HTMLElement | null> }) {
  useEffect(() => scrollRef.current?.setAttribute('data-scroll-ref', ''), [scrollRef]);
  return null;
}

const filled = params.has('filled');

function Frame() {
  const [broken, setBroken] = useState<Part>();
  const [pageShown, setPageShown] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  crash = setBroken;
  showPage = setPageShown;
  go = useNavigate();
  openNav = useSetMobileNavOpen();

  return (
    <ClientLayout nav={<div style={{ width: 66 }}>Rail</div>}>
      <PageRoot
        nav={
          <PageNav size={params.get('nav') === '300' ? '300' : undefined}>
            <Mounted part="nav" crashed={broken === 'nav'} />
            <Mark scrollRef={scrollRef} />
            <PageNavHeader data-testid="nav-header" outlined={false}>
              <Text size="H4">Rooms</Text>
            </PageNavHeader>
            {filled && <input aria-label="Filter" style={{ height: 30, flexShrink: 0 }} />}
            <PageNavContent scrollRef={scrollRef} data-testid="nav-content">
              {Array.from({ length: Number(params.get('rooms') ?? 40) }, (_, index) => (
                <div key={index} data-testid="room" style={{ height: 38 }}>
                  Room {index + 1}
                </div>
              ))}
            </PageNavContent>
          </PageNav>
        }
      >
        <Mounted part="page" crashed={broken === 'page'} />
        {params.has('wide') && <div style={{ width: 3000, flexShrink: 0 }} />}
        {pageShown && (
          <Page ref={refs.Page} data-testid="page">
            <PageHeader data-testid="page-header">
              <Text size="H3">Lobby</Text>
            </PageHeader>
            <Box grow="Yes">
              <Scroll hideTrack visibility="Hover" data-testid="page-scroll">
                <PageContent ref={refs.PageContent} data-testid="page-content">
                  <PageContentCenter ref={refs.PageContentCenter} data-testid="page-center">
                    <PageHeroSection ref={refs.PageHeroSection} data-testid="page-hero-section">
                      <PageHero
                        icon={<div data-testid="hero-icon" style={{ width: 36, height: 36 }} />}
                        title="Create Room"
                        subTitle="Build a room"
                      >
                        <div data-testid="hero-children">Form</div>
                      </PageHero>
                    </PageHeroSection>
                    {filled && <div data-testid="page-rows" style={{ height: 3000 }} />}
                  </PageContentCenter>
                </PageContent>
              </Scroll>
            </Box>
            {filled && <input aria-label="Message" style={{ height: 40, flexShrink: 0 }} />}
          </Page>
        )}
      </PageRoot>
    </ClientLayout>
  );
}

/**
 * The frame in a router that is made anew for a phone, as the app does
 * (`AppRouter`): an index page has no page of its own there.
 */
function Routed() {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const router = useMemo(
    () =>
      createHashRouter([
        {
          path: '/home',
          loader: () => null,
          element: <Frame />,
          children: [...(phone ? [] : [{ index: true }]), { path: ':room', loader: () => null }],
        },
      ]),
    [phone]
  );
  useEffect(() => () => router.dispose(), [router]);
  return <RouterProvider router={router} />;
}

function Shown({ id, children }: { id: string; children: ReactNode }) {
  return (
    <div data-testid={id} style={{ width: 600 }}>
      {children}
    </div>
  );
}

function Parts() {
  return (
    <div style={{ overflow: 'auto', height: '100%' }}>
      <PageNavHeader data-testid="nav-header" outlined={false}>
        Text
      </PageNavHeader>
      <PageHeader data-testid="header" className="own">
        Text
      </PageHeader>
      <PageHeader data-testid="header-plain" outlined={false}>
        Text
      </PageHeader>
      <PageHeader data-testid="header-balance" balance>
        Text
      </PageHeader>
      <PageHeader data-testid="header-balance-plain" balance outlined={false}>
        Text
      </PageHeader>
      <PageContent className="own" style={{ paddingBottom: 7 }} data-testid="content-own">
        Text
      </PageContent>
      <PageHeroSection style={{ paddingTop: 0 }} data-testid="section-own">
        Text
      </PageHeroSection>
      <Page as="main" data-testid="as-main">
        <PageContent as="section" data-testid="as-section">
          <PageContentCenter as="article" data-testid="as-article">
            <PageHeroSection as="form" data-testid="as-form">
              Text
            </PageHeroSection>
          </PageContentCenter>
        </PageContent>
      </Page>
      <Shown id="hero-empty">
        <PageHeroEmpty>
          <Text data-testid="empty-first">Nothing here</Text>
          <Text data-testid="empty-second">Yet</Text>
        </PageHeroEmpty>
      </Shown>
      <Shown id="hero-bare">
        <PageHero icon={null} title="Title alone" subTitle="And a line" />
      </Shown>
      <div data-testid="splash" className={BackgroundDotPattern}>
        Splash
      </div>
    </div>
  );
}

function Base() {
  return (
    <div style={{ fontSize: 20, fontWeight: 700, letterSpacing: 1, lineHeight: '30px' }}>
      <a href="#one">A link</a>
      <p>
        Some <b>bold</b> text
      </p>
      <span data-mx-spoiler="" aria-pressed="true" data-testid="hidden-spoiler">
        <a href="#two">Hidden link</a>
      </span>
      <span data-mx-spoiler="" aria-pressed="false" data-testid="open-spoiler">
        <a href="#three">Open link</a>
      </span>
      <div style={{ color: 'rgb(1, 2, 3)' }}>
        <button type="button">A button</button>
        <textarea aria-label="Area" defaultValue="Text" />
        <label htmlFor="field">Label</label>
      </div>
      <input id="field" type="text" />
      <input aria-label="Check" type="checkbox" />
      <audio data-testid="audio-bare" style={{ display: 'block' }} />
      <audio data-testid="audio-controls" controls />
      <span data-testid="emoji" style={{ fontFamily: 'var(--font-emoji)' }}>
        😀
      </span>
    </div>
  );
}

function Modals() {
  const full = params.get('modal') === 'full';
  return (
    <div style={{ position: 'fixed', inset: 0, display: 'flex' }}>
      <Modal
        size="500"
        className={full ? ModalFullScreen : ModalWide}
        style={{ margin: full ? undefined : 'auto', animation: 'none', border: 0 }}
        data-testid="modal"
      >
        <div data-testid="modal-body" style={{ flexGrow: 1 }}>
          Picture
        </div>
      </Modal>
    </div>
  );
}

const views: Record<string, () => ReactNode> = {
  frame: Frame,
  parts: Parts,
  base: Base,
  modals: Modals,
};

function Harness() {
  const view = params.get('view') ?? 'frame';
  const View = views[view];
  return (
    <ScreenSizeProvider value={useScreenSize()}>
      {view === 'routed' ? (
        <Routed />
      ) : (
        <MemoryRouter initialEntries={['/home/test-room']}>
          <View />
        </MemoryRouter>
      )}
    </ScreenSizeProvider>
  );
}

if (params.get('view') === 'routed') window.location.hash = '#/home/test-room';
createRoot(document.getElementById('root') as HTMLElement).render(
  <Provider>
    <MockBackendProvider backend={backend}>
      <Harness />
    </MockBackendProvider>
  </Provider>
);
