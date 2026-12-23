// A tall screenshot in a timeline tile, reduced to the tile's size: a real
// ImageContent on the mock backend, in a tile the suite makes larger (a wider
// window, dragged), smaller, and moves to a denser screen.
import React from 'react';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import type { MediaClient } from '../src/app/utils/media/mediaClient';
import { ImageContent } from '../src/app/components/message/content/ImageContent';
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

/** The screenshot's size, as its event says. */
export const SCREENSHOT = { width: 1080, height: 6000 };

const tile = () => (
  <div data-testid="tile" style={{ position: 'relative', width: 200, height: 300 }}>
    <ImageContent
      body="screenshot.png"
      url="mxc://fixture/screenshot"
      mimeType="image/png"
      info={{ w: SCREENSHOT.width, h: SCREENSHOT.height, mimetype: 'image/png', size: 900_000 }}
      autoPlay
      renderImage={(props) => (
        <img
          {...props}
          alt={props.alt}
          data-picture=""
          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
        />
      )}
      renderViewer={() => null}
    />
  </div>
);

const picture = () => document.querySelector<HTMLImageElement>('img[data-picture]');

/** What each animation frame showed since `watch()`. */
type Watch = {
  frames: number;
  /** Frames in which the picture was not drawn: no image, or none decoded. */
  blank: number;
  /** Frames in which the tile's image was another element than at the start. */
  remounted: number;
  /** Frames in which the tile's height was not the one at the start. */
  shifted: number;
  /** Every address the image had, in order. */
  srcs: string[];
  /** The largest picture drawn, in pixels across. */
  widest: number;
};

let watching: { stop: boolean; result: Watch } | undefined;

const api = {
  mount() {
    flushSync(() =>
      root.render(
        <Provider store={store}>
          <ScreenSizeProvider value={getScreenSize(window.innerWidth)}>
            <MockBackendProvider backend={backend} media={media}>
              <HiddenMediaProvider value={makeHiddenMediaAtom(backend.account)}>
                {tile()}
              </HiddenMediaProvider>
            </MockBackendProvider>
          </ScreenSizeProvider>
        </Provider>
      )
    );
  },
  resize(width: number, height: number) {
    const element = document.querySelector<HTMLElement>('[data-testid="tile"]')!;
    element.style.width = `${width}px`;
    element.style.height = `${height}px`;
  },
  /**
   * The tile resized again and again, as by a window that is dragged: the next
   * size about 40 ms after the last, in a frame of the page's own. Steps sent
   * one by one from outside pause for as long as a busy machine takes.
   */
  async drag(widths: number[], height: number): Promise<void> {
    const frame = () =>
      new Promise<number>((resolve) => {
        requestAnimationFrame(resolve);
      });
    let last = await frame();
    for (const width of widths) {
      api.resize(width, height);
      const from = last;
      // eslint-disable-next-line no-await-in-loop
      while (last - from < 40) last = await frame();
    }
  },
  /** The picture drawn, in pixels, or undefined while there is none. */
  drawn() {
    const img = picture();
    if (!img || !img.complete || img.naturalWidth === 0) return undefined;
    return { width: img.naturalWidth, height: img.naturalHeight, src: img.src };
  },
  /** Starts recording every frame until `unwatch()`. */
  watch() {
    const start = picture();
    const tileHeight = () =>
      document.querySelector('[data-testid="tile"]')!.getBoundingClientRect().height;
    const height = tileHeight();
    const result: Watch = {
      frames: 0,
      blank: 0,
      remounted: 0,
      shifted: 0,
      srcs: start ? [start.src] : [],
      widest: start?.naturalWidth ?? 0,
    };
    const state = { stop: false, result };
    watching = state;
    const frame = () => {
      if (state.stop) return;
      const img = picture();
      result.frames += 1;
      if (!img || img.naturalWidth === 0) result.blank += 1;
      if (img !== start) result.remounted += 1;
      if (tileHeight() !== height) result.shifted += 1;
      if (img && result.srcs[result.srcs.length - 1] !== img.src) result.srcs.push(img.src);
      if (img) result.widest = Math.max(result.widest, img.naturalWidth);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  },
  unwatch(): Watch | undefined {
    if (!watching) return undefined;
    watching.stop = true;
    return watching.result;
  },
};

exposeMockBackend(backend);
declare global {
  interface Window {
    inlinePreviewTests: typeof api;
  }
}
window.inlinePreviewTests = api;
