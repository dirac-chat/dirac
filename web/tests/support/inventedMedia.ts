// The media of the invented accounts' homeservers, for the harness pages: the
// portraits and banners in tests/fixtures, and one picture for every other
// address. Avatars and banners are read as the client reads them, by
// the homeserver's own addresses, which the page answers itself.
import type { MediaClient } from '../../src/app/utils/media/mediaClient';
import { fixtureMediaClient } from './mockBackend';

const MEDIA = '/_matrix/client/v1/media/';

/** The `mxc:` address of a portrait, by the name of its file. */
export const portrait = (name: string): string => `mxc://harbor.example/portrait-${name}`;

/** The `mxc:` address of a banner, by the name of its file. */
export const banner = (name: string): string => `mxc://harbor.example/banner-${name}`;

/** What the page asked the homeserver's media for, in order. */
export const mediaAsked: string[] = [];

/** Homeservers make thumbnails of pictures only, so a drawing comes as one. */
const drawn = async (file: string): Promise<Blob> => {
  const image = new Image(256, 256);
  image.src = file;
  await image.decode();
  const canvas = Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
  canvas.getContext('2d')?.drawImage(image, 0, 0, 256, 256);
  return new Promise((done, failed) => {
    canvas.toBlob((blob) => (blob ? done(blob) : failed(new Error('Not drawn'))), 'image/png');
  });
};

let serving = false;
const serve = () => {
  if (serving) return;
  serving = true;
  const real = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    // Any homeserver's: another account's pictures come from its own.
    if (!url.pathname.startsWith(MEDIA)) return real(input, init);
    mediaAsked.push(url.pathname.slice(MEDIA.length) + url.search);
    const [, kind, name] = url.pathname.match(/\/(portrait|banner)-(\w+)$/) ?? [];
    if (!name) return real('/tests/fixtures/pack-media/small.png');
    if (kind === 'banner') return real(`/tests/fixtures/banners/${name}.webp`);
    const picture = await drawn(`/tests/fixtures/portraits/${name}.svg`);
    return new Response(picture, { headers: { 'content-type': 'image/png' } });
  };
};

/** The media client of the invented accounts. A pack's picture is the drawing its address names. */
export const inventedMedia = (userId: string): MediaClient => {
  serve();
  const plain = fixtureMediaClient(userId);
  const { origin } = window.location;
  return {
    ...plain,
    getHomeserverUrl: () => origin,
    getAccessToken: () => 'token-of-the-tests',
    mxcUrlToHttp: (mxc, width, height, method) => {
      const [, emoji] = mxc.match(/\/emoji-(\w+)$/) ?? [];
      if (emoji) return `${origin}/tests/fixtures/emojis/${emoji}.png`;
      const profile = /\/(portrait-\w+|new-picture)$/.test(mxc) || method === 'scale';
      if (!mxc.startsWith('mxc://') || !profile) return plain.mxcUrlToHttp(mxc);
      const size = width ? `?width=${width}&height=${height}&method=${method}` : '';
      return `${origin}${MEDIA}${width ? 'thumbnail' : 'download'}/${mxc.slice(6)}${size}`;
    },
  };
};
