/* eslint-disable no-await-in-loop, no-restricted-syntax */
import React from 'react';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import { createRoot } from 'react-dom/client';
import { atom, Provider, createStore } from 'jotai';
import { preparePackMedia } from '../src/app/utils/media/preparePackMedia';
import { PackUploadClient, PackUploadSession } from '../src/app/utils/media/uploadPackMedia';
import { makeUploader } from '../src/app/utils/upload';
import type { MediaClient } from '../src/app/utils/media/mediaClient';
import { ImageUsage, type PackContent } from '../src/app/plugins/custom-emoji/types';
import type { IImageContent } from '../src/types/matrix/common';
import { ImagePack } from '../src/app/plugins/custom-emoji/ImagePack';
import { EditableProvider } from '../src/app/features/preferences/editable';
import { PackEditor } from '../src/app/features/preferences/packs/PackEditor';
import { MediaConfigProvider } from '../src/app/hooks/useMediaConfig';
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { settingsAtom } from '../src/app/state/settings';
import { PackMedia } from '../src/app/components/PackMedia';
import { ScreenSizeProvider, getScreenSize } from '../src/app/hooks/useScreenSize';
import { inspectAnimatedImageBytes } from '../src/app/utils/media/animatedImage';
import { getAnimatedWebpLoopCount } from '../src/app/utils/media/codecs/webpContainer';
import { loadPackMediaDisplay } from '../src/app/utils/media/loadPackMediaDisplay';
import { clearMediaCache, getMediaCacheStats } from '../src/app/utils/media-cache';
import { clearPackMediaStore, getPackMedia, putPackMedia } from '../src/app/utils/pack-media-store';
import { packVariantKey } from '../src/app/utils/media/packMediaRegistry';
import { transferPackMedia } from '../src/app/utils/media/packMediaTransfer';
import { ImageContent } from '../src/app/components/message/content/ImageContent';
import { MSticker } from '../src/app/components/message/MsgTypeRenderers';
import { Image as MediaImage } from '../src/app/components/media/Image';
import { Reaction } from '../src/app/components/message/Reaction';
import { EmojiGroupHolder } from '../src/app/components/emoji-board/EmojiBoard';
import { EmojiGroup } from '../src/app/components/emoji-board/components/Group';
import { CustomEmojiItem } from '../src/app/components/emoji-board/components/Item';
import { packResourceStats } from '../src/app/utils/media/packMediaResource';
import * as resourceModule from '../src/app/utils/media/packMediaResource';
import * as memoryModule from '../src/app/utils/media-cache';
import * as diskModule from '../src/app/utils/pack-media-store';
import {
  Deferred,
  MockBackend,
  MockBackendProvider,
  backendError,
  deferred,
  exposeMockBackend,
} from './support/mockBackend';

const root = createRoot(document.getElementById('root')!);
document.documentElement.classList.add(configClass, varsClass);
const store = createStore();
const drawerRef = React.createRef<HTMLDivElement>();
const drawerPreview = atom<any>(undefined);
let uploads: { size: number; type: string; url: string }[] = [];
/** What was uploaded, for the server the suite plays, which gives it back. */
const uploadedFiles = new Map<string, { type: string; file: Blob }>();
let applied: { draft: PackContent; base: PackContent }[] = [];
let packs = 0;
let uploadFailure = false;
const uploadDelay = 40;
/** While set, uploads wait for it instead of their delay: the suite releases them. */
let uploadHold: Deferred<void> | undefined;
let heldUploads = 0;
let abortedUploads = 0;
const backend = new MockBackend({ account: '@test:example.org' });
// As in the app in a browser: no access token here, the service worker
// authorizes media requests.
const media: MediaClient = {
  getHomeserverUrl: () => 'https://matrix.example.org',
  getUserId: () => backend.account,
  getAccessToken: () => null,
  mxcUrlToHttp: (mxc, width) =>
    `${window.location.origin}/__media/${mxc.slice(6)}?width=${width ?? ''}`,
};
/** Uploads in flight, by the name the uploader gave each, to cancel them. */
const inFlight = new Map<string, () => void>();
backend.handle('media.upload', async ({ file, mimeType, progress }) => {
  const staged = backend.staged.get(file.id);
  if (!staged) throw backend.unsupported(`media.upload of an unstaged file ${file.id}`);
  const hold = uploadHold;
  if (hold) heldUploads += 1;
  await new Promise<void>((resolve, reject) => {
    const timer = hold ? undefined : setTimeout(resolve, uploadDelay);
    hold?.promise.then(resolve);
    if (progress)
      inFlight.set(progress, () => {
        clearTimeout(timer);
        abortedUploads += 1;
        reject(backendError('cancelled', 'The upload was canceled'));
      });
  }).finally(() => {
    if (progress) inFlight.delete(progress);
  });
  if (uploadFailure) throw backendError('network', 'Simulated upload failure');
  const url = `mxc://uploaded/${uploads.length}`;
  uploads.push({ size: staged.size, type: mimeType, url });
  uploadedFiles.set(url, { type: mimeType, file: staged });
  return { url };
});
backend.handle('raw.request', async ({ method, path }) => {
  if (method === 'GET' && path === '/_matrix/client/v1/media/config')
    return { 'm.upload.size': 50_000_000 };
  throw backend.unsupported(`raw.request ${method} ${path}`);
});
backend.handle('media.cancelUpload', ({ progress }) => {
  inFlight.get(progress)?.();
  return null;
});
const packClient: PackUploadClient = {
  media,
  upload: makeUploader(backend.client, backend.account),
};
const providers = (child: React.ReactNode) => (
  <Provider store={store}>
    <ScreenSizeProvider value={getScreenSize(window.innerWidth)}>
      <MockBackendProvider backend={backend} media={media}>
        <MediaConfigProvider value={{ 'm.upload.size': 50_000_000 }}>
          <HiddenMediaProvider value={makeHiddenMediaAtom(backend.account)}>
            {child}
          </HiddenMediaProvider>
        </MediaConfigProvider>
      </MockBackendProvider>
    </ScreenSizeProvider>
  </Provider>
);
const assert = (value: unknown, message: string) => {
  if (!value) throw new Error(message);
};
const file = async (name: string, type?: string) => {
  const blob = await (await fetch(`/tests/fixtures/pack-media/${name}`)).blob();
  return new File([blob], name, { type: type ?? blob.type });
};
async function frames(blob: Blob) {
  const decoder = new (window as any).ImageDecoder({
    data: await blob.arrayBuffer(),
    type: blob.type,
  });
  await decoder.tracks.ready;
  const output = [];
  for (let i = 0; i < decoder.tracks.selectedTrack.frameCount; i += 1) {
    const { image } = await decoder.decode({ frameIndex: i });
    const canvas = new OffscreenCanvas(image.displayWidth, image.displayHeight);
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const samples = [0.2, 0.4, 0.6, 0.8].flatMap((y) =>
      [0.2, 0.4, 0.6, 0.8].map((x) => {
        const start =
          (Math.floor(y * canvas.height) * canvas.width + Math.floor(x * canvas.width)) * 4;
        return Array.from(pixels.slice(start, start + 4));
      })
    );
    output.push({
      duration: image.duration / 1000,
      w: canvas.width,
      h: canvas.height,
      alpha: pixels[3],
      samples,
    });
    image.close();
  }
  decoder.close();
  return output;
}
const api = {
  modules: {
    memory: memoryModule,
    disk: diskModule,
    load: loadPackMediaDisplay,
    resource: resourceModule,
  },
  resourceStats: packResourceStats,
  unmount: () => root.render(null),
  drawerScroll: (top: number) => {
    if (drawerRef.current) drawerRef.current.scrollTop = top;
  },
  drawerHeight: () => drawerRef.current?.scrollHeight,
  mountDrawer: (count = 400) => {
    const formats = ['png', 'gif', 'webp', 'apng', 'static-webp'];
    const images = Object.fromEntries(
      Array.from({ length: count }, (_, i) => {
        const format = formats[i % formats.length];
        return [
          `emoji-${i}`,
          {
            url: `mxc://drawer/${format}-${i}`,
            info:
              i % 11 === 0
                ? undefined
                : {
                    is_animated: ['gif', 'webp', 'apng'].includes(format),
                    size: 8000,
                    w: 128,
                    h: 128,
                  },
          },
        ];
      })
    );
    const pack = new ImagePack('drawer-fixture', { images }, undefined);
    root.render(
      providers(
        <div style={{ width: '100%', maxWidth: 480, height: 420, display: 'flex' }} data-drawer>
          <EmojiGroupHolder
            contentScrollRef={drawerRef}
            previewAtom={drawerPreview}
            onGroupItemClick={() => undefined}
            onGroupItemLook={() => false}
          >
            <EmojiGroup id="fixture" label="Fixture emoji">
              {pack.getImages(ImageUsage.Emoticon).map((item) => (
                <CustomEmojiItem key={item.shortcode} image={item} />
              ))}
            </EmojiGroup>
          </EmojiGroupHolder>
        </div>
      )
    );
  },
  holdUploads: () => {
    uploadHold = deferred();
  },
  heldUploads: () => heldUploads,
  releaseUploads: () => {
    uploadHold?.resolve();
    uploadHold = undefined;
  },
  abortedUploads: () => abortedUploads,
  uploads: () => uploads,
  uploadedFile: async (url: string) => {
    const kept = uploadedFiles.get(url);
    if (!kept) return undefined;
    return { type: kept.type, bytes: Array.from(new Uint8Array(await kept.file.arrayBuffer())) };
  },
  /** Nothing of the pictures is kept here any more, as in a browser that stores no files. */
  forget: async () => {
    clearMediaCache();
    await clearPackMediaStore();
  },
  applied: () => applied,
  failUploads: (value: boolean) => {
    uploadFailure = value;
  },
  reset: async () => {
    root.render(null);
    uploads = [];
    applied = [];
    uploadFailure = false;
    uploadHold?.resolve();
    uploadHold = undefined;
    heldUploads = 0;
    abortedUploads = 0;
    clearMediaCache();
    await clearPackMediaStore();
  },
  setting: (key: string, value: unknown) =>
    store.set(settingsAtom, { ...store.get(settingsAtom), [key]: value }),
  mountPack: (editable = true, existing = false) => {
    const kept: PackContent = {
      pack: { display_name: 'Test pack', usage: [ImageUsage.Emoticon] },
      images: existing
        ? ({
            smile: {
              url: 'mxc://fixture/graphic',
              info: { mimetype: 'image/png', w: 768, h: 512, 'vendor.license': 'CC0' },
              body: 'Original description',
              vendor: 'preserved',
            },
          } as PackContent['images'])
        : {},
    };
    let now = kept;
    packs += 1;
    root.render(
      providers(
        <EditableProvider value={editable}>
          <PackEditor
            key={packs}
            packKey={`pack ${packs}`}
            content={kept}
            place={{
              read: async () => now,
              write: async (draft) => {
                applied.push({ draft, base: now });
                now = draft;
              },
            }}
            deleting={{
              title: 'Deleting',
              act: 'Delete the pack',
              question: 'It goes.',
              run: async () => undefined,
            }}
          />
        </EditableProvider>
      )
    );
  },
  mountMedia: (count = 1, interactive = true, info: any = undefined) =>
    root.render(
      providers(
        <div>
          {Array.from({ length: count }, (_, i) => (
            <div key={i} style={{ height: 50 }}>
              <PackMedia
                mxc="mxc://fixture/graphic"
                alt="smile"
                size={32}
                interactive={interactive}
                info={info}
              />
            </div>
          ))}
        </div>
      )
    ),
  mountSticker: (info?: any) =>
    root.render(
      providers(
        <MSticker
          content={{ body: 'Sticker', url: 'mxc://fixture/graphic', info } as IImageContent}
          renderImageContent={(props) => (
            <ImageContent
              {...props}
              autoPlay
              renderImage={(imageProps) => <MediaImage {...imageProps} />}
              renderViewer={() => null}
            />
          )}
        />
      )
    ),
  mountReaction: () =>
    root.render(
      providers(
        <Reaction
          reaction="mxc://fixture/graphic"
          count={3}
          shortcode="smile"
          onContextMenu={(event) => {
            event.preventDefault();
            event.currentTarget.setAttribute('data-context-opened', 'true');
          }}
        />
      )
    ),
  async gifTiming() {
    // The generated fixture has exactly three GCE blocks. Alter only timing,
    // leaving its alpha, disposal, compositing and loop extension intact.
    const source = await file('animation.gif');
    const bytes = new Uint8Array(await source.arrayBuffer());
    const controls: number[] = [];
    for (let i = 0; i + 7 < bytes.length; i += 1) {
      if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9 && bytes[i + 2] === 4 && bytes[i + 7] === 0)
        controls.push(i);
    }
    assert(controls.length === 3, 'GIF fixture layout changed');
    bytes[controls[0] + 4] = 0;
    bytes[controls[0] + 5] = 0;
    bytes[controls[1] + 4] = 1;
    bytes[controls[1] + 5] = 0;
    const variants = [
      new File([bytes], 'short-delays.gif', { type: 'image/gif' }),
      new File([bytes.slice(0, controls[0]), bytes.slice(controls[0] + 8)], 'missing-delay.gif', {
        type: 'image/gif',
      }),
    ];
    const reports = [];
    for (const variant of variants) {
      const prepared = await preparePackMedia(variant, {
        optimize: true,
        usage: [ImageUsage.Emoticon],
        signal: new AbortController().signal,
      });
      assert(prepared.outcome === 'optimized', `${variant.name}: ${prepared.reason}`);
      const decoded = await frames(prepared.file);
      const reference = await frames(variant);
      assert(
        JSON.stringify(decoded.map((frame) => frame.duration)) === '[100,100,170]',
        'GIF browser playback timing changed'
      );
      assert(
        getAnimatedWebpLoopCount(new Uint8Array(await prepared.file.arrayBuffer())) === 3,
        'GIF loop count changed'
      );
      decoded.forEach((frame, index) =>
        frame.samples.forEach((sample, position) => {
          const original = reference[index].samples[position];
          assert(Math.abs(sample[3] - original[3]) < 10, 'GIF alpha changed');
          if (sample[3] > 240)
            assert(
              sample.slice(0, 3).every((channel, c) => Math.abs(channel - original[c]) < 35),
              'GIF compositing changed'
            );
        })
      );
      reports.push({ name: variant.name, before: variant.size, after: prepared.file.size });
    }
    return reports;
  },
  async codecs() {
    const reports = [];
    for (const name of [
      'graphic.png',
      'photo.jpg',
      'animation.gif',
      'animation.png',
      'animation.webp',
      'small.png',
    ]) {
      const source = await file(name);
      const prepared = await preparePackMedia(source, {
        optimize: true,
        usage: [ImageUsage.Emoticon],
        signal: new AbortController().signal,
      });
      assert(prepared.file.size <= source.size, `${name} grew`);
      if (name !== 'small.png')
        assert(
          prepared.outcome === 'optimized',
          `${name}: ${prepared.outcome}, ${prepared.reason}`
        );
      const decoded = await frames(prepared.file);
      if (name.startsWith('animation')) {
        const reference = await frames(source);
        decoded.forEach((frame, index) =>
          frame.samples.forEach((sample, position) => {
            const original = reference[index].samples[position];
            assert(
              Math.abs(sample[3] - original[3]) < 10,
              `${name} disposal/alpha changed on frame ${index}`
            );
            if (sample[3] > 240)
              assert(
                sample.slice(0, 3).every((channel, c) => Math.abs(channel - original[c]) < 35),
                `${name} compositing changed on frame ${index}`
              );
          })
        );
        assert(decoded.length === 3, `${name} frames lost`);
        assert(
          JSON.stringify(decoded.map((f) => f.duration)) === '[40,90,170]',
          `${name} timing changed: ${JSON.stringify(decoded)}`
        );
        assert(
          getAnimatedWebpLoopCount(new Uint8Array(await prepared.file.arrayBuffer())) === 3,
          `${name} loop changed`
        );
        assert(
          decoded.every((f) => f.alpha === 0),
          `${name} transparency lost`
        );
      }
      if (name === 'graphic.png')
        assert(
          decoded[0].alpha === 0 && prepared.file.type === 'image/png',
          'graphic alpha/format changed'
        );
      if (name === 'small.png') assert(decoded[0].w === 16, 'upscaled');
      reports.push({
        name,
        before: source.size,
        after: prepared.file.size,
        outcome: prepared.outcome,
        frames: decoded.map(({ duration, w, h, alpha }) => ({ duration, w, h, alpha })),
      });
      const off = await preparePackMedia(source, {
        optimize: false,
        signal: new AbortController().signal,
      });
      assert(off.file === source && !off.thumbnail, 'opt-out changed bytes');
    }
    const misleading = await file('animation.gif', 'image/jpeg');
    const inspected = await preparePackMedia(misleading, {
      optimize: false,
      signal: new AbortController().signal,
    });
    assert(
      inspected.info.mimetype === 'image/gif' && inspected.info.is_animated,
      'MIME trusted instead of bytes'
    );
    const corrupt = new File(['broken'], 'broken.png', { type: 'image/png' });
    const fallback = await preparePackMedia(corrupt, {
      optimize: true,
      signal: new AbortController().signal,
    });
    assert(fallback.file === corrupt, 'corrupt fallback');
    const controller = new AbortController();
    controller.abort();
    await preparePackMedia(corrupt, { optimize: true, signal: controller.signal }).then(
      () => {
        throw new Error('Cancellation ignored');
      },
      () => undefined
    );
    return reports;
  },
  async uploadChecks() {
    const source = await file('graphic.png');
    const prepared = await preparePackMedia(source, {
      optimize: false,
      signal: new AbortController().signal,
    });
    const session = new PackUploadSession();
    const options = { controller: new AbortController(), maxBytes: Infinity, authentication: true };
    const a = await session.upload(packClient, prepared, options);
    const b = await session.upload(packClient, prepared, options);
    assert(a.url === b.url && uploads.length === 1, 'uploads not deduplicated');
    await session.upload(packClient, prepared, { ...options, maxBytes: 1 }).then(
      () => {
        throw new Error('size limit ignored');
      },
      () => undefined
    );
    const separate = new PackUploadSession();
    let calls = 0;
    const partial: PackUploadClient = {
      media,
      upload: (file, uploadOptions) => {
        calls += 1;
        if (calls === 2) {
          const failed = Promise.reject(new Error('thumbnail failed'));
          return { promise: failed, cancel: () => undefined };
        }
        return packClient.upload(file, uploadOptions);
      },
    };
    const thumb = await file('small.png');
    const result = await separate.upload(
      partial,
      { ...prepared, thumbnail: { file: thumb, info: { mimetype: thumb.type } } },
      options
    );
    assert(result.url && !result.info?.thumbnail_url, 'thumbnail failure lost original');
    return { deduplicated: true, limit: true, thumbnailFallback: true };
  },
  async orientation() {
    const source = await file('rotated.jpg');
    const url = URL.createObjectURL(source);
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
      for (const optimize of [false, true]) {
        const prepared = await preparePackMedia(source, {
          optimize,
          signal: new AbortController().signal,
        });
        assert(prepared.file === source, 'efficient JPEG should retain original bytes');
        assert(
          prepared.info.w === image.naturalWidth && prepared.info.h === image.naturalHeight,
          'JPEG dimensions disagree with displayed orientation'
        );
      }
      return { w: image.naturalWidth, h: image.naturalHeight };
    } finally {
      URL.revokeObjectURL(url);
    }
  },
  seedInvalidThumbnail: () =>
    putPackMedia(
      packVariantKey('mxc://fixture/graphic', 64, true),
      new Blob(['broken'], { type: 'image/png' })
    ),
  thumbnailOnDisk: () =>
    getPackMedia(packVariantKey('mxc://fixture/graphic', 64, true)).then(Boolean),
  async resolve(options: any = {}) {
    const blob = await loadPackMediaDisplay(media, 'mxc://fixture/graphic', {
      size: 64,
      animate: true,
      authentication: true,
      persist: false,
      allowNetwork: true,
      manual: false,
      ...options,
    });
    return blob
      ? {
          size: blob.size,
          animated: inspectAnimatedImageBytes(new Uint8Array(await blob.arrayBuffer())).animated,
        }
      : undefined;
  },
  disk: () => getPackMedia('mxc://fixture/graphic').then(Boolean),
  stats: getMediaCacheStats,
  transferPackMedia,
};
exposeMockBackend(backend);
declare global {
  interface Window {
    packTests: typeof api;
  }
}
window.packTests = api;
