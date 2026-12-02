import React from 'react';
import { createRoot } from 'react-dom/client';
import { EventEmitter } from 'events';
import { UserEvent } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { Avatar } from 'folds';
import { createStore, Provider } from 'jotai';
import { MatrixClientProvider } from '../src/app/hooks/useMatrixClient';
import { MediaClientProvider } from '../src/app/hooks/useMediaClient';
import { AccountProvider, BackendProvider } from '../src/backend/hooks';
import type { Replica } from '../src/backend/replica';
import { SpecVersionsProvider } from '../src/app/hooks/useSpecVersions';
import { MediaConfigProvider } from '../src/app/hooks/useMediaConfig';
import { ScreenSizeProvider, getScreenSize } from '../src/app/hooks/useScreenSize';
import { UserAvatar } from '../src/app/components/user-avatar';
import { UserHero } from '../src/app/components/user-profile/UserHero';
import { AvatarUpload, AvatarOptimizationSwitch } from '../src/app/components/avatar/AvatarUpload';
import { useSetting } from '../src/app/state/hooks/settings';
import { settingsAtom } from '../src/app/state/settings';
import { useFilePicker } from '../src/app/hooks/useFilePicker';
import { useUserProfile } from '../src/app/hooks/useUserProfile';
import { updateUserProfile } from '../src/app/utils/profileQueries';
import {
  loadAvatarMedia,
  avatarKeys,
  seedAvatarMedia,
} from '../src/app/utils/media/loadAvatarMedia';
import { prepareAvatarMedia } from '../src/app/utils/media/prepareAvatarMedia';
import {
  avatarGeneration,
  invalidateAvatarSession,
  broadcastAvatarCacheClear,
} from '../src/app/utils/media/avatarSession';
import { clearMediaCache, getMediaCacheStats } from '../src/app/utils/media-cache';
import {
  readAvatarMedia,
  clearAvatarMediaStore,
  writeAvatarMedia,
} from '../src/app/utils/avatar-media-store';
import { avatarNotificationIcon } from '../src/app/utils/media/avatarNotification';

const root = createRoot(document.getElementById('root')!);
const store = createStore();
let uploads: { size: number; url: string }[] = [];
let failUpload = false;
let profileRequests = 0;
let resolveProfile: ((value: unknown) => void) | undefined;
const sdkProfiles = new Map<string, any>();
const mx: any = Object.assign(new EventEmitter(), {
  getHomeserverUrl: () => location.origin,
  getUserId: () => '@avatar:test',
  getSafeUserId: () => '@avatar:test',
  getAccessToken: () => 'avatar-test-token',
  getUser: (id: string) =>
    sdkProfiles.get(id) ?? { avatarUrl: 'mxc://server/old', displayName: id },
  getProfileInfo: () => {
    profileRequests += 1;
    return new Promise((resolve) => {
      resolveProfile = resolve;
    });
  },
  mxcUrlToHttp: (
    mxc: string,
    width?: number,
    height?: number,
    method?: string,
    _direct?: boolean,
    _redirect?: boolean,
    authentication?: boolean
  ) =>
    `${location.origin}/_matrix/${authentication ? 'client/v1/media' : 'media/v3'}/${
      width ? 'thumbnail' : 'download'
    }/${mxc.slice(6)}${width ? `?width=${width}&height=${height}&method=${method}` : ''}`,
});
// Uploads go through the backend: a stand-in that takes a staged file and
// answers with its address after a moment, unless told to fail.
const staged = new Map<string, Blob>();
const cancelledUploads = new Set<string>();
const backend = {
  stage: async (file: Blob) => {
    const id = crypto.randomUUID();
    staged.set(id, file);
    return { id };
  },
  request: async (command: string, params: any) => {
    if (command === 'media.cancelUpload') {
      cancelledUploads.add(params.progress);
      return {};
    }
    if (command !== 'media.upload') throw new Error(`Unexpected command ${command}`);
    const file = staged.get(params.file.id);
    staged.delete(params.file.id);
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    if (cancelledUploads.has(params.progress)) throw new DOMException('Cancelled', 'AbortError');
    if (failUpload) throw new Error('Upload fixture failed');
    const url = `mxc://server/upload-${uploads.length}`;
    uploads.push({ size: file?.size ?? 0, url });
    return { url };
  },
  onEvent: () => () => undefined,
};
const replica = { client: backend } as unknown as Replica;
const providers = (child: React.ReactNode) => (
  <Provider store={store}>
    <BackendProvider replica={replica}>
      <AccountProvider account="@avatar:test">
        <MemoryRouter>
          <ScreenSizeProvider value={getScreenSize(window.innerWidth)}>
            <MatrixClientProvider value={mx}>
              <MediaClientProvider value={mx}>
                <SpecVersionsProvider value={{ versions: ['v1.11'] }}>
                  <MediaConfigProvider value={{ 'm.upload.size': 50_000_000 }}>
                    {child}
                  </MediaConfigProvider>
                </SpecVersionsProvider>
              </MediaClientProvider>
            </MatrixClientProvider>
          </ScreenSizeProvider>
        </MemoryRouter>
      </AccountProvider>
    </BackendProvider>
  </Provider>
);
const options = { size: 64, animated: true, authentication: true };
function UploadHarness() {
  const [item, setItem] = React.useState<any>();
  const [result, setResult] = React.useState('');
  const [optimize] = useSetting(settingsAtom, 'optimizeAvatars');
  const select = useFilePicker(
    (file) => setItem({ id: crypto.randomUUID(), file, optimize }),
    false
  );
  return (
    <>
      <AvatarOptimizationSwitch />
      <button onClick={() => select('image/*')}>Select avatar</button>
      {item && (
        <AvatarUpload
          key={item.id}
          item={item}
          onComplete={(_mxc, label) => {
            setResult(label);
            setItem(undefined);
          }}
          onRemove={() => setItem(undefined)}
        />
      )}
      <div id="result">{result}</div>
    </>
  );
}
function Profile({ id }: { id: string }) {
  const profile = useUserProfile(id);
  return (
    <div data-profile={id}>
      {profile.displayName}|{profile.avatarUrl}
    </div>
  );
}
const file = async (name: string) => {
  const blob = await (await fetch(`/tests/fixtures/pack-media/${name}`)).blob();
  return new File([blob], name, { type: blob.type });
};
(window as any).avatarTests = {
  mount: (count = 20, source = 'mxc://server/portrait') =>
    root.render(
      providers(
        <div>
          {Array.from({ length: count }, (_, i) => (
            <div key={i} style={{ height: 40 }}>
              <Avatar style={{ width: 32, height: 32 }}>
                <UserAvatar
                  userId={`@${i}:test`}
                  src={
                    i % 2 ? mx.mxcUrlToHttp(source, 100, 100, 'crop', false, false, true) : source
                  }
                  alt="avatar"
                  renderFallback={() => 'A'}
                />
              </Avatar>
            </div>
          ))}
        </div>
      )
    ),
  unmount: () => root.render(providers(null)),
  hero: () =>
    root.render(providers(<UserHero userId="@avatar:test" avatarUrl="mxc://server/hero" />)),
  upload: () => root.render(providers(<UploadHarness />)),
  uploads: () => uploads,
  failUpload: (value: boolean) => {
    failUpload = value;
  },
  load: async (mxc = 'mxc://server/portrait', override = {}) =>
    (await loadAvatarMedia(mx, mxc, { ...options, ...override })).size,
  concurrent: async () =>
    Promise.all(
      Array.from({ length: 30 }, () =>
        loadAvatarMedia(mx, 'mxc://server/concurrent', options).then((blob) => blob.size)
      )
    ),
  stats: () => getMediaCacheStats('avatar'),
  memoryClear: clearMediaCache,
  reset: async () => {
    clearMediaCache();
    await clearAvatarMediaStore();
  },
  corruptDisk: async () => {
    const key = avatarKeys(mx, 'mxc://server/corrupt', options).disk;
    const disk = await readAvatarMedia(key);
    await writeAvatarMedia(key, new Blob(['corrupt']), disk.epoch);
  },
  logout: async () => {
    invalidateAvatarSession(mx);
    await clearAvatarMediaStore();
  },
  profiles: (id = '@one:test') =>
    root.render(
      providers(
        <>
          <Profile id={id} />
          <Profile id={id} />
        </>
      )
    ),
  profileRequests: () => profileRequests,
  profileResolve: (value: unknown) => resolveProfile?.(value),
  profileUpdate: (id: string, value: any) => updateUserProfile(mx, id, value),
  prepare: async (name: string, optimize: boolean) => {
    const input = await file(name);
    const prepared = await prepareAvatarMedia(input, {
      optimize,
      signal: new AbortController().signal,
    });
    return {
      size: prepared.file.size,
      original: input.size,
      w: prepared.info.w,
      h: prepared.info.h,
      animated: prepared.info.is_animated,
      thumbnail: !!prepared.thumbnail,
    };
  },
  seed: async () => {
    await seedAvatarMedia(
      mx,
      'mxc://server/seed',
      await file('small.png'),
      true,
      avatarGeneration()
    );
    return (await loadAvatarMedia(mx, 'mxc://server/seed', options)).size;
  },
  sdkUpdate: (userId: string, displayName: string, avatarUrl: string) => {
    const user = { userId, displayName, avatarUrl };
    sdkProfiles.set(userId, user);
    mx.emit(UserEvent.DisplayName, undefined, user);
    mx.emit(UserEvent.AvatarUrl, undefined, user);
  },
  cacheClear: async () => {
    invalidateAvatarSession(mx, false);
    await clearAvatarMediaStore();
    broadcastAvatarCacheClear();
  },
  localPreview: async () => {
    const input = await file('small.png');
    const url = URL.createObjectURL(input);
    root.render(
      providers(
        <Avatar>
          <UserAvatar userId="@local:test" src={url} alt="local" renderFallback={() => 'A'} />
        </Avatar>
      )
    );
    return url;
  },
  settings: (value: boolean) =>
    store.set(settingsAtom, { ...store.get(settingsAtom), optimizeAvatars: value }),
  preparationAbort: async () => {
    const controller = new AbortController();
    controller.abort();
    try {
      await prepareAvatarMedia(await file('photo.jpg'), {
        optimize: true,
        signal: controller.signal,
      });
      return false;
    } catch {
      return true;
    }
  },
  icon: async () => {
    await loadAvatarMedia(mx, 'mxc://server/icon', { ...options, size: 128, animated: false });
    const icon = avatarNotificationIcon(mx, 'mxc://server/icon', true)!;
    const size = (await (await fetch(icon.src)).blob()).size;
    icon.release();
    return { size, url: icon.src };
  },
};
