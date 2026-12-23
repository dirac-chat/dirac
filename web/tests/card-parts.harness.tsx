// The cards, tiles, avatars and small helpers that settings, lists and
// dialogs are built from, with the app's stylesheets in the app's order.
// `?view=` is what the page shows (`colors`, `cards`, `tiles`, `avatars`,
// `scroll` or `helpers`), `?theme=` is `dark` or `light`.

import React, { ReactNode, createRef, useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider } from 'jotai';
import {
  Avatar,
  Box,
  ContainerColor as ColorName,
  Icon,
  Icons,
  Scroll,
  configClass,
  varsClass,
} from 'folds';
import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import '../src/index.css';
import '../src/colors.css';
import { BetaNoticeBadge } from '../src/app/components/BetaNoticeBadge';
import { CutoutCard } from '../src/app/components/cutout-card';
import { InfoCard } from '../src/app/components/info-card';
import { RoomAvatar, RoomIcon } from '../src/app/components/room-avatar';
import { ScrollTopContainer } from '../src/app/components/scroll-top-container';
import { SequenceCard } from '../src/app/components/sequence-card';
import { SettingTile } from '../src/app/components/setting-tile';
import { UserAvatar } from '../src/app/components/user-avatar';
import { UseStateProvider } from '../src/app/components/UseStateProvider';
import { VirtualTile } from '../src/app/components/virtualizer';
import { MediaClientProvider } from '../src/app/hooks/useMediaClient';
import { ThemeKind, getTheme } from '../src/app/hooks/useTheme';
import { ContainerColor } from '../src/app/styles/ContainerColor.css';
import { BreakWord, LineClamp2, LineClamp3 } from '../src/app/styles/Text.css';
import type { MediaClient } from '../src/app/utils/media/mediaClient';
import colorMXID from '../src/util/colorMXID';
import { disabledOpacity, themeValue } from './support/themeProbe';

const params = new URLSearchParams(window.location.search);
document.body.classList.add(configClass, varsClass);
document.documentElement.classList.add(
  getTheme(undefined, params.get('theme') === 'light' ? ThemeKind.Light : ThemeKind.Dark).id
);

const COLORS: ColorName[] = [
  'Background',
  'Surface',
  'SurfaceVariant',
  'Primary',
  'Secondary',
  'Success',
  'Warning',
  'Critical',
];
const LONG = 'Averyveryverylongwordwithoutasinglespaceinitthatfitsnocolumnatall';
const WORDS = 'Several words that together take more than three lines in a narrow column of text. ';

let setView: (change: Record<string, unknown>) => void = () => undefined;
const seen: Record<string, unknown[]> = {};
const note = (name: string, value: unknown) => {
  (seen[name] ??= []).push(value);
};
const refs = {
  sequence: createRef<HTMLDivElement>(),
  tile: createRef<HTMLDivElement>(),
  scrollTop: createRef<HTMLDivElement>(),
};
const api = {
  themeValue,
  disabledOpacity,
  /** The color of a person's or a room's name, as the browser computes it. */
  idColor: (id: string) => {
    const probe = document.createElement('div');
    probe.style.color = colorMXID(id);
    document.body.append(probe);
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  },
  /** Changes what the view shows. */
  set: (change: Record<string, unknown>) => setView(change),
  /** What the view noted under a name, in order. */
  seen: (name: string) => seen[name] ?? [],
  /** Whether everything noted under a name is one and the same. */
  same: (name: string) => new Set(seen[name]).size === 1,
  refs: () =>
    Object.fromEntries(
      Object.entries(refs).map(([name, ref]) => [name, ref.current?.dataset.testid])
    ),
};
declare global {
  interface Window {
    cardParts: typeof api;
  }
}
window.cardParts = api;

function useView<T extends Record<string, unknown>>(initial: T): T {
  const [state, setState] = useState(initial);
  setView = (change) => setState((now) => ({ ...now, ...change }));
  return state;
}

function Colors() {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 90px)', gap: 8, padding: 20 }}>
      {COLORS.map((variant) => {
        const className = ContainerColor({ variant });
        return (
          <React.Fragment key={variant}>
            <button type="button" className={className} data-testid={`button-${variant}`}>
              Rest
            </button>
            <button
              type="button"
              className={className}
              data-testid={`pressed-${variant}`}
              aria-pressed
            >
              Pressed
            </button>
            <button
              type="button"
              className={className}
              data-testid={`disabled-${variant}`}
              disabled
            >
              Disabled
            </button>
            <div className={className} data-testid={`box-${variant}`}>
              Box
            </div>
            <div className={className} data-testid={`focusable-${variant}`} tabIndex={0}>
              Box
            </div>
          </React.Fragment>
        );
      })}
    </div>
  );
}

function Cards() {
  const { cards, own } = useView({ cards: 3, own: 'Primary' as ColorName });
  return (
    <Box direction="Column" gap="400" style={{ padding: 20, width: 340 }}>
      <Box direction="Column" gap="100">
        {Array.from({ length: cards }, (_, index) => (
          <SequenceCard key={index} data-testid={`run-${index}`} variant="SurfaceVariant">
            Card
          </SequenceCard>
        ))}
      </Box>
      <Box direction="Column">
        <span>Heading</span>
        <SequenceCard data-testid="split-0">Card</SequenceCard>
        <SequenceCard data-testid="split-1">Card</SequenceCard>
        <span>Between</span>
        <SequenceCard data-testid="split-2">Card</SequenceCard>
        <SequenceCard data-testid="split-3">Card</SequenceCard>
        <span>End</span>
      </Box>
      {(['0', '500'] as const).map((radii) => (
        <div key={radii}>
          <SequenceCard data-testid={`radii-${radii}`} radii={radii}>
            Card
          </SequenceCard>
        </div>
      ))}
      <div>
        <SequenceCard
          ref={refs.sequence}
          as="button"
          type="button"
          data-testid="card-button"
          className="own"
          variant={own}
          direction="Column"
          gap="300"
          style={{ padding: 5 }}
          onClick={() => note('click', 'card')}
        >
          <span data-testid="card-first">One</span>
          <span data-testid="card-second">Two</span>
        </SequenceCard>
      </div>
      <CutoutCard data-testid="cutout" className="own" style={{ padding: 6 }}>
        <div data-testid="cutout-body" style={{ height: 30, background: 'rgb(1, 2, 3)' }} />
      </CutoutCard>
      {(['Background', 'Surface', 'Success', 'Critical'] as const).map((variant) => (
        <CutoutCard as="section" key={variant} data-testid={`cutout-${variant}`} variant={variant}>
          Card
        </CutoutCard>
      ))}
    </Box>
  );
}

function Control({ width = 40, id }: { width?: number; id: string }) {
  return <div data-testid={id} style={{ width, height: 24 }} />;
}

function Tiles() {
  // The room a tile gets on a phone, a tablet and a computer.
  const width = Math.min(600, window.innerWidth - 32);
  const shown = (id: string, tile: ReactNode) => (
    <div key={id} data-testid={id} style={{ width }}>
      {tile}
    </div>
  );
  return (
    <Box direction="Column" gap="400" style={{ padding: 16, overflow: 'auto', height: '100%' }}>
      {shown(
        'tile',
        <SettingTile
          title="Title"
          description="Description"
          before={<Control id="tile-before" />}
          after={<Control id="tile-after" />}
        >
          <div data-testid="tile-children">Children</div>
        </SettingTile>
      )}
      {shown(
        'tile-wide',
        <SettingTile
          title="Wide title"
          description={WORDS}
          after={<Control id="tile-wide-after" width={220} />}
        />
      )}
      {shown(
        'tile-stack',
        <SettingTile
          stackActions
          title="Stacked title"
          description={WORDS}
          before={<Control id="tile-stack-before" />}
          after={<div data-testid="tile-stack-after" style={{ height: 24, flexGrow: 1 }} />}
        />
      )}
      {shown(
        'tile-short',
        <SettingTile title="Few" after={<Control id="tile-short-after" width={220} />} />
      )}
      {shown(
        'tile-small',
        <SettingTile
          title="Many"
          description={WORDS}
          after={<Control id="tile-small-after" width={120} />}
        />
      )}
      {shown('tile-bare', <SettingTile>Only children</SettingTile>)}
      {shown('tile-long', <SettingTile title={LONG.repeat(2)} description={`${LONG}${LONG}x`} />)}
      {shown(
        'info',
        <InfoCard
          variant="Critical"
          title="Card title"
          description="Card description"
          after={<Control id="info-after" />}
        >
          <div data-testid="info-children">Children</div>
        </InfoCard>
      )}
      {shown('info-plain', <InfoCard variant="Surface" title="Alert" />)}
      {shown('info-variant', <InfoCard variant="SurfaceVariant" description="Details" />)}
      {shown(
        'info-stack',
        <InfoCard
          variant="Surface"
          stackActions
          title="Stacked card"
          description={WORDS}
          after={<div data-testid="info-stack-after" style={{ height: 24, flexGrow: 1 }} />}
        />
      )}
      {shown('info-long', <InfoCard variant="Surface" title={LONG.repeat(2)} />)}
    </Box>
  );
}

const mediaClient = {
  getHomeserverUrl: () => 'https://matrix.example.org',
  getUserId: () => '@me:example.org',
  getAccessToken: () => 'token',
  mxcUrlToHttp: (mxc: string, width?: number) =>
    `https://matrix.example.org/_matrix/client/v1/media/${
      width ? 'thumbnail' : 'download'
    }/${mxc.slice(6)}`,
} satisfies MediaClient;

const ICONS: [string, { joinRule?: string; roomType?: string }, keyof typeof Icons][] = [
  ['room', {}, 'Hash'],
  ['restricted room', { joinRule: 'restricted' }, 'Hash'],
  ['public room', { joinRule: 'public' }, 'HashGlobe'],
  ['invite room', { joinRule: 'invite' }, 'HashLock'],
  ['knock room', { joinRule: 'knock' }, 'HashLock'],
  ['call room', { joinRule: 'public', roomType: 'org.matrix.msc3417.call' }, 'VolumeHigh'],
  ['space', { roomType: 'm.space' }, 'Space'],
  ['public space', { joinRule: 'public', roomType: 'm.space' }, 'SpaceGlobe'],
  ['invite space', { joinRule: 'invite', roomType: 'm.space' }, 'SpaceLock'],
];

function Avatars() {
  const { src, userId, roomId } = useView({
    src: params.get('src') ?? undefined,
    userId: '@someone:example.org',
    roomId: '!room:example.org',
  });
  return (
    <MediaClientProvider value={mediaClient}>
      <Box gap="200" style={{ padding: 20 }}>
        <Avatar data-testid="user">
          <UserAvatar
            className="own"
            userId={userId}
            src={src}
            alt="Someone"
            renderFallback={() => <span data-testid="user-initial">so</span>}
          />
        </Avatar>
        <Avatar data-testid="room">
          <RoomAvatar
            roomId={roomId}
            src={src}
            alt="A room"
            renderFallback={() => <span data-testid="room-initial">ro</span>}
          />
        </Avatar>
      </Box>
      {ICONS.map(([name, props, icon]) => (
        <Box key={name} data-testid="icon-pair" data-name={name}>
          <RoomIcon size="300" filled {...props} />
          <Icon size="300" filled src={Icons[icon]} />
        </Box>
      ))}
    </MediaClientProvider>
  );
}

function TopButton() {
  note('button', 'rendered');
  return (
    <button type="button" style={{ width: 32, height: 32 }}>
      Top
    </button>
  );
}

function ScrollTop() {
  const state = useView({ shown: true, listener: 'first', away: false });
  const scrollRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const { listener } = state;
  const onVisibilityChange = useCallback((onTop: boolean) => note(listener, onTop), [listener]);
  return (
    <Box
      style={{ position: 'relative', width: 400, height: 300, top: state.away ? 5000 : 0 }}
      shrink="No"
    >
      {state.shown && (
        <ScrollTopContainer
          as="nav"
          ref={refs.scrollTop}
          className="own"
          data-testid="scroll-top"
          scrollRef={scrollRef}
          anchorRef={anchorRef}
          onVisibilityChange={onVisibilityChange}
        >
          <TopButton />
        </ScrollTopContainer>
      )}
      <Scroll ref={scrollRef} data-testid="scroller">
        <div ref={anchorRef} style={{ height: 100 }}>
          Top of the list
        </div>
        <div style={{ height: 2000 }} />
      </Scroll>
    </Box>
  );
}

function StateOwner({ initial, name }: { initial: number; name: string }) {
  note(`${name} parent`, initial);
  return (
    <UseStateProvider
      initial={() => {
        note(`${name} initial`, initial);
        return initial;
      }}
    >
      {(value, setValue) => {
        note(`${name} setter`, setValue);
        return (
          <button type="button" onClick={() => setValue((now) => now + 1)}>
            {name} {value}
          </button>
        );
      }}
    </UseStateProvider>
  );
}

function Helpers() {
  const state = useView({ initial: 5, version: 0, owner: true });
  return (
    <div style={{ padding: 20 }}>
      <div style={{ width: 100, fontSize: 14, lineHeight: '20px' }}>
        <p className={BreakWord} data-testid="break" style={{ margin: 0 }}>
          {LONG}
        </p>
        <span className={LineClamp2} data-testid="clamp-2">
          {WORDS}
        </span>
        <span className={LineClamp3} data-testid="clamp-3">
          {WORDS}
        </span>
        <span className={LineClamp3} data-testid="clamp-short">
          Short
        </span>
      </div>
      {state.owner && <StateOwner key={state.version} name="Count" initial={state.initial} />}
      <StateOwner name="Other" initial={1} />
      <UseStateProvider initial="plain">
        {(value) => <output data-testid="plain">{value}</output>}
      </UseStateProvider>
      <UseStateProvider<string | undefined> initial={undefined}>
        {(value) => <output data-testid="undefined">{String(value)}</output>}
      </UseStateProvider>
      <Box style={{ position: 'relative', width: 300, height: 200 }}>
        <VirtualTile
          ref={refs.tile}
          data-testid="tile"
          virtualItem={{ key: 'a', index: 4, start: 60, end: 90, size: 30, lane: 0 }}
          style={{ paddingBottom: 4 }}
          className="own"
        >
          Row
        </VirtualTile>
        <VirtualTile
          as="section"
          data-testid="tile-moved"
          virtualItem={{ key: 'b', index: 5, start: 90, end: 120, size: 30, lane: 0 }}
          style={{ top: 130 }}
        >
          Row
        </VirtualTile>
      </Box>
      <BetaNoticeBadge />
    </div>
  );
}

const views: Record<string, () => ReactNode> = {
  colors: Colors,
  cards: Cards,
  tiles: Tiles,
  avatars: Avatars,
  scroll: ScrollTop,
  helpers: Helpers,
};
const View = views[params.get('view') ?? 'cards'];

createRoot(document.getElementById('root') as HTMLElement).render(
  <Provider>
    <View />
  </Provider>
);
