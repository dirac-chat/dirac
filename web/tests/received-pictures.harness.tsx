// Received pictures in the places that show them: picture messages with and
// without a thumbnail, custom emoji and avatars, on the mock backend. The
// page notes every file it makes an address for, as that is how a picture is
// handed to the browser to decode.
import React, { ReactNode } from 'react';
import { Avatar, configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { type MediaClient, mxcToHttp } from '../src/app/utils/media/mediaClient';
import { MImage } from '../src/app/components/message/MsgTypeRenderers';
import { ImageContent } from '../src/app/components/message/content/ImageContent';
import { Image } from '../src/app/components/media';
import { PackMedia } from '../src/app/components/PackMedia';
import { UserAvatar } from '../src/app/components/user-avatar';
import { RenderBody } from '../src/app/components/message/RenderBody';
import { getHtmlParser } from '../src/app/plugins/react-custom-html-parser';
import { settingsAtom } from '../src/app/state/settings';
import { PowerIcon } from '../src/app/components/power';
import { powerTagIconSrc } from '../src/app/utils/powerTagIcon';
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { ScreenSizeProvider, getScreenSize } from '../src/app/hooks/useScreenSize';
import type { IImageContent } from '../src/types/matrix/common';
import { MockBackend, MockBackendProvider, exposeMockBackend } from './support/mockBackend';

/** The types of the files an address was made for that hold an SVG. */
const documents: string[] = [];
const makeAddress = URL.createObjectURL.bind(URL);
URL.createObjectURL = (source: Blob | MediaSource) => {
  if (source instanceof Blob) {
    const { type } = source;
    source
      .slice(0, 4096)
      .text()
      .then((text) => {
        if (text.includes('<svg')) documents.push(type);
      });
  }
  return makeAddress(source);
};

const root = createRoot(document.getElementById('root')!);
document.documentElement.classList.add(configClass, varsClass);
const store = createStore();
const backend = new MockBackend({ account: '@test:example.org' });
const media: MediaClient = {
  getHomeserverUrl: () => window.location.origin,
  getUserId: () => backend.account,
  getAccessToken: () => null,
  mxcUrlToHttp: (mxc, width, height, method) =>
    mxcToHttp(window.location.origin, mxc, width, height, method),
};

const mount = (view: ReactNode) => {
  flushSync(() =>
    root.render(
      <Provider store={store}>
        <ScreenSizeProvider value={getScreenSize(window.innerWidth)}>
          <MockBackendProvider backend={backend} media={media}>
            <HiddenMediaProvider value={makeHiddenMediaAtom(backend.account)}>
              {view}
            </HiddenMediaProvider>
          </MockBackendProvider>
        </ScreenSizeProvider>
      </Provider>
    )
  );
};

let shown = 0;
const api = {
  /** A picture message as the timeline shows it. */
  message(content: IImageContent) {
    shown += 1;
    mount(
      <div key={shown} data-testid="view" style={{ width: 400 }}>
        <MImage
          content={content}
          renderImageContent={(props) => (
            <ImageContent
              {...props}
              autoPlay
              thumbnailPreference={{ width: 800, height: 600, resizeMethod: 'scale' }}
              renderImage={(image) => <Image {...image} />}
              renderViewer={() => null}
            />
          )}
        />
      </div>
    );
  },
  emoji(mxc: string) {
    shown += 1;
    mount(
      <div key={shown} data-testid="view">
        <PackMedia mxc={mxc} alt="wave" size={64} asked />
      </div>
    );
  },
  /** A message whose formatted text is `html`, with media loading by itself or not. */
  text(html: string, autoLoad: boolean) {
    shown += 1;
    store.set(settingsAtom, {
      ...store.get(settingsAtom),
      mediaAutoLoad: autoLoad ? 'always' : 'never',
    });
    const parser = getHtmlParser(
      {
        userId: backend.account,
        room: () => undefined,
        memberName: () => undefined,
        mediaUrl: (mxc) => media.mxcUrlToHttp(mxc),
      },
      '!room:example.org',
      { linkifyOpts: {} }
    );
    mount(
      <div key={shown} data-testid="view">
        <RenderBody body="" customBody={html} htmlReactParserOptions={parser} linkifyOpts={{}} />
      </div>
    );
  },
  avatar(src: string) {
    shown += 1;
    mount(
      <div key={shown} data-testid="view">
        <Avatar size="400">
          <UserAvatar userId="@them:example.org" src={src} renderFallback={() => 'T'} />
        </Avatar>
      </div>
    );
  },
  /** The icon of a power tag whose content names `key` as it. */
  tagIcon(key: string, name?: string) {
    shown += 1;
    const icon = powerTagIconSrc((mxc) => (mxc && media.mxcUrlToHttp(mxc)) || undefined, { key });
    mount(
      <div key={shown} data-testid="view">
        {icon && <PowerIcon size="500" iconSrc={icon} name={name} />}
      </div>
    );
  },
  /** What is on screen: its text, and the width of each picture that drew. */
  seen() {
    const view = document.querySelector<HTMLElement>('[data-testid="view"]');
    return {
      text: view?.innerText ?? '',
      pictures: Array.from(view?.querySelectorAll('img') ?? [], (image) => image.naturalWidth),
      download: !!Array.from(view?.querySelectorAll('button') ?? []).find((button) =>
        button.innerText.startsWith('Download')
      ),
    };
  },
  documents: () => documents,
};

exposeMockBackend(backend);
declare global {
  interface Window {
    receivedPictureTests: typeof api;
  }
}
window.receivedPictureTests = api;
