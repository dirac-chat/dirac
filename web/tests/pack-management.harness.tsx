import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { atom, Provider, createStore } from 'jotai';
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { MatrixEvent, RoomStateEvent, ClientEvent } from 'matrix-js-sdk';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '@fontsource/inter/variable.css';
import '../src/index.css';
import { LightTheme } from '../src/app/hooks/useTheme';
import { MatrixClientProvider } from '../src/app/hooks/useMatrixClient';
import { RoomProvider } from '../src/app/hooks/useRoom';
import { MediaConfigProvider } from '../src/app/hooks/useMediaConfig';
import { SpecVersionsProvider } from '../src/app/hooks/useSpecVersions';
import { ScreenSizeProvider, getScreenSize } from '../src/app/hooks/useScreenSize';
import { ImagePackView } from '../src/app/components/image-pack-view/ImagePackView';
import { RoomPacks } from '../src/app/features/common-settings/emojis-stickers/RoomPacks';
import { GlobalPacks } from '../src/app/features/settings/emojis-stickers/GlobalPacks';
import { UserPack } from '../src/app/features/settings/emojis-stickers/UserPack';
import { useRelevantImagePacks } from '../src/app/hooks/useImagePacks';
import { ImageUsage } from '../src/app/plugins/custom-emoji/types';
import { allRoomsAtom } from '../src/app/state/room-list/roomList';
import { StateEvent } from '../src/types/matrix/room';
import { AccountDataEvent } from '../src/types/matrix/accountData';

const root = createRoot(document.getElementById('root')!);
document.documentElement.classList.add(configClass, varsClass);
document.body.classList.add(...LightTheme.classNames);
const roomId = '!room:local';
const userId = '@test:local';
const listeners = new Map<string, Set<(...args: any[]) => void>>();
const state = new Map<string, MatrixEvent>();
const accounts = new Map<string, MatrixEvent>();
let writes: any[] = [];
let failure: string | undefined;
let delay = 0;
let version = 0;
let instance = 0;
const emit = (type: string, event: MatrixEvent) =>
  Array.from(listeners.get(type) ?? []).forEach((fn) => fn(event));
const setState = (type: string, key: string, content: any, sync = true) => {
  const event = new MatrixEvent({
    type,
    state_key: key,
    content,
    room_id: roomId,
    event_id: `$test${version++}`,
    sender: userId,
  });
  state.set(`${type}/${key}`, event);
  if (sync) emit(RoomStateEvent.Events, event);
};
const setAccount = (type: string, content: any) => {
  const event = new MatrixEvent({ type, content });
  accounts.set(type, event);
  emit(ClientEvent.AccountData, event);
};
const getStateEvents = (type: string, key?: string) =>
  key === undefined
    ? Array.from(state.values()).filter((event) => event.getType() === type)
    : state.get(`${type}/${key}`);
const room: any = {
  roomId,
  name: 'Test space',
  getLiveTimeline: () => ({ getState: () => ({ getStateEvents }) }),
};
const mx: any = {
  getSafeUserId: () => userId,
  getUserId: () => userId,
  getAccessToken: () => 'fixture',
  getRoom: (id: string) => (id === roomId ? room : undefined),
  getRooms: () => [room],
  getAccountData: (type: string) => accounts.get(type),
  http: {
    authedRequest: async (_method: string, path: string) =>
      accounts.get(decodeURIComponent(path.split('/').pop()!))?.getContent() ?? {},
  },
  getStateEvent: async (_id: string, type: string, key: string) => {
    await new Promise((resolve) => setTimeout(resolve, delay));
    return (getStateEvents(type, key) as MatrixEvent)?.getContent() ?? {};
  },
  sendStateEvent: async (_id: string, type: string, content: any, key: string) => {
    if (failure === key) throw new Error(`Simulated failure: ${key}`);
    writes.push({ kind: 'room', key, content });
    setState(type, key, content);
  },
  setAccountData: async (type: string, content: any) => {
    if (failure === type) throw new Error('Simulated account failure');
    writes.push({ kind: 'account', type, content });
    setAccount(type, content);
  },
  on: (type: string, fn: (...args: any[]) => void) => {
    const set = listeners.get(type) ?? new Set();
    set.add(fn);
    listeners.set(type, set);
  },
  removeListener: (type: string, fn: (...args: any[]) => void) => listeners.get(type)?.delete(fn),
  mxcUrlToHttp: () => `${location.origin}/tests/fixtures/pack-media/small.png`,
};
room.client = mx;
function RelevantPacks() {
  const packs = useRelevantImagePacks(ImageUsage.Emoticon, [room]);
  return <output data-testid="relevant">{packs.map((p) => p.meta.name).join(',')}</output>;
}
function App({ mode }: { mode: string }) {
  const [selected, setSelected] = useState<any>(
    mode === 'room'
      ? { roomId, stateKey: '' }
      : mode === 'personal'
      ? null
      : mode === 'unavailable'
      ? { roomId: '!missing:local', stateKey: '' }
      : undefined
  );
  const [closed, setClosed] = useState(false);
  const close = () => {
    setSelected(undefined);
    setClosed(true);
  };
  const view = (pack: any) => {
    setSelected(pack.address ?? null);
    setClosed(false);
  };
  return (
    <div style={{ maxWidth: '100%', minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
      {closed && <output data-testid="closed">Returned to packs</output>}
      {selected !== undefined ? (
        <ImagePackView address={selected ?? undefined} requestClose={close} />
      ) : mode === 'favorites' ? (
        <GlobalPacks onViewPack={view} />
      ) : mode === 'personal' ? (
        <UserPack onViewPack={view} />
      ) : (
        <RoomPacks onViewPack={view} />
      )}
      <RelevantPacks />
    </div>
  );
}
const content = (name: string) => ({
  pack: { display_name: name },
  images: { cat: { url: 'mxc://local/cat' } },
});
const api = {
  mount(mode = 'room', editable = true) {
    state.clear();
    accounts.clear();
    writes = [];
    failure = undefined;
    delay = 0;
    setState(StateEvent.RoomCreate, '', { room_version: '10' }, false);
    setState(StateEvent.RoomPowerLevels, '', { users: { [userId]: editable ? 100 : 0 } }, false);
    setState(StateEvent.PoniesRoomEmotes, '', content('Cats'), false);
    setState(StateEvent.PoniesRoomEmotes, 'dogs', content('Dogs'), false);
    setAccount(AccountDataEvent.PoniesUserEmotes, content('Personal'));
    setAccount(AccountDataEvent.PoniesEmoteRooms, { rooms: { [roomId]: { '': {} } } });
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [roomId] });
    root.render(
      <Provider store={store} key={instance++}>
        <ScreenSizeProvider value={getScreenSize(window.innerWidth)}>
          <MatrixClientProvider value={mx}>
            <RoomProvider value={room}>
              <SpecVersionsProvider value={{ versions: ['v1.11'] }}>
                <MediaConfigProvider value={{}}>
                  <HiddenMediaProvider value={atom(new Set()) as any}>
                    <App mode={mode} />
                  </HiddenMediaProvider>
                </MediaConfigProvider>
              </SpecVersionsProvider>
            </RoomProvider>
          </MatrixClientProvider>
        </ScreenSizeProvider>
      </Provider>
    );
  },
  writes: () => writes,
  fail: (key?: string) => {
    failure = key;
  },
  delay: (ms: number) => {
    delay = ms;
  },
  remoteDelete: (key = '') => setState(StateEvent.PoniesRoomEmotes, key, {}),
  remoteChange: (key = '', sync = true) =>
    setState(StateEvent.PoniesRoomEmotes, key, content('Changed'), sync),
  deny: () => setState(StateEvent.RoomPowerLevels, '', { users: { [userId]: 0 } }),
};
(window as any).packManagement = api;
