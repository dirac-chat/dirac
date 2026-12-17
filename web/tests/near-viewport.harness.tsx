// Pictures in the timeline load once they come near the visible part of the
// list, not before: real ImageContent tiles on the mock backend, in a list
// that scrolls, in a strip that scrolls sideways (as pictures one sender sent
// one after another are shown), far down the list, inside a hidden part, and
// mounted again with their bytes in the memory cache.
import React from 'react';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import type { MediaClient } from '../src/app/utils/media/mediaClient';
import { ImageContent } from '../src/app/components/message/content/ImageContent';
import { UrlPreviewHolder } from '../src/app/components/url-preview/UrlPreviewCard';
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { ScreenSizeProvider, getScreenSize } from '../src/app/hooks/useScreenSize';
import { MockBackend, MockBackendProvider, exposeMockBackend } from './support/mockBackend';

const root = createRoot(document.getElementById('root')!);
document.documentElement.classList.add(configClass, varsClass);
const store = createStore();
const backend = new MockBackend({ account: '@test:example.org' });
const media: MediaClient = {
  getHomeserverUrl: () => 'https://matrix.example.org',
  getUserId: () => backend.account,
  getAccessToken: () => null,
  mxcUrlToHttp: (mxc) => `${window.location.origin}/__media/${mxc.slice(6)}`,
};

const tile = (name: string) => (
  <div
    key={name}
    data-tile={name}
    style={{ position: 'relative', width: 300, height: 200, flexShrink: 0 }}
  >
    <ImageContent
      body={`${name}.png`}
      url={`mxc://fixture/${name}`}
      mimeType="image/png"
      info={{ w: 64, h: 64, mimetype: 'image/png', size: 300 }}
      autoPlay
      renderImage={(props) => <img {...props} alt={props.alt} data-picture={name} />}
      renderViewer={() => null}
    />
  </div>
);

type Layout = {
  /** Pictures side by side in a strip narrower than they are. */
  strip?: string[];
  /** A picture far below the visible part of the list. */
  far?: string;
  /** A picture in a part of the list that is not displayed. */
  hidden?: string;
  /** Pictures at the top of the list. */
  top?: string[];
};

let mounts = 0;
let shownHidden = false;
let layout: Layout = {};

const tree = () => (
  <Provider store={store}>
    <ScreenSizeProvider value={getScreenSize(window.innerWidth)}>
      <MockBackendProvider backend={backend} media={media}>
        <HiddenMediaProvider value={makeHiddenMediaAtom(backend.account)}>
          <div
            key={mounts}
            data-testid="list"
            style={{ height: 500, width: 700, overflowY: 'scroll', overflowX: 'hidden' }}
          >
            {layout.top?.map(tile)}
            {layout.strip && (
              <div data-testid="strip" style={{ width: 600 }}>
                <UrlPreviewHolder>{layout.strip.map(tile)}</UrlPreviewHolder>
              </div>
            )}
            {layout.hidden && (
              <div data-testid="hidden" style={{ display: shownHidden ? 'block' : 'none' }}>
                {tile(layout.hidden)}
              </div>
            )}
            {layout.far && (
              <>
                <div style={{ height: 5000 }} />
                {tile(layout.far)}
              </>
            )}
          </div>
        </HiddenMediaProvider>
      </MockBackendProvider>
    </ScreenSizeProvider>
  </Provider>
);

const picture = (name: string) =>
  document.querySelector<HTMLImageElement>(`img[data-picture="${name}"]`);

const api = {
  mount(next: Layout) {
    layout = next;
    shownHidden = false;
    mounts += 1;
    flushSync(() => root.render(tree()));
  },
  showHidden() {
    shownHidden = true;
    flushSync(() => root.render(tree()));
  },
  scrollFar() {
    const list = document.querySelector('[data-testid="list"]')!;
    list.scrollTop = list.scrollHeight;
  },
  /** Whether the picture is drawn: in the page, its bytes read and decoded. */
  shows(name: string) {
    const img = picture(name);
    return !!img && img.complete && img.naturalWidth > 0;
  },
  /** Whether the strip cuts the picture off: it lies wholly past its right edge. */
  pastStripEdge(name: string) {
    const strip = document.querySelector('[data-testid="strip"]')!;
    const box = document.querySelector(`[data-tile="${name}"]`)!.getBoundingClientRect();
    return box.left >= strip.getBoundingClientRect().right;
  },
  src: (name: string) => picture(name)?.getAttribute('src') ?? undefined,
  /**
   * Mounts every tile again, at once, and tells what the first frame after
   * it shows of `name`, before the browser paints it.
   */
  remountAndLook(name: string) {
    mounts += 1;
    flushSync(() => root.render(tree()));
    return new Promise<{ src?: string; shows: boolean }>((resolve) => {
      requestAnimationFrame(() => resolve({ src: api.src(name), shows: api.shows(name) }));
    });
  },
};

exposeMockBackend(backend);
declare global {
  interface Window {
    nearViewportTests: typeof api;
  }
}
window.nearViewportTests = api;
