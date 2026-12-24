// The download of a picture on another site and the notice of how it went,
// in the page of the view that `?host=` names: `desktop` for a browser tab of
// the desktop app, `server` for one of a Dirac server, none for the web client.
import React from 'react';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import { createRoot } from 'react-dom/client';
import { Provider } from 'jotai';
import { type MediaClient, mxcToHttp } from '../src/app/utils/media/mediaClient';
import { DownloadToasts } from '../src/app/features/room/DownloadToasts';
import { useMediaDownload } from '../src/app/hooks/useMediaDownload';
import { MockBackend, MockBackendProvider } from './support/mockBackend';

const query = new URLSearchParams(window.location.search);
const host = query.get('host');
if (host) {
  const mark = document.createElement('meta');
  mark.name = 'dirac-host';
  mark.content = host;
  document.head.append(mark);
}
document.documentElement.classList.add(configClass, varsClass);

const backend = new MockBackend({ account: '@test:example.org' });
const HOMESERVER = 'https://homeserver.example';
const media: MediaClient = {
  getHomeserverUrl: () => HOMESERVER,
  getUserId: () => backend.account,
  getAccessToken: () => null,
  mxcUrlToHttp: (mxc, width, height, method) => mxcToHttp(HOMESERVER, mxc, width, height, method),
};

function View({ picture }: { picture: string }) {
  const download = useMediaDownload();
  return (
    <>
      <button type="button" onClick={() => download({ src: picture, filename: 'heron.png' })}>
        Download
      </button>
      <DownloadToasts />
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <Provider>
    <MockBackendProvider backend={backend} media={media}>
      <View picture={query.get('picture') ?? ''} />
    </MockBackendProvider>
  </Provider>
);
