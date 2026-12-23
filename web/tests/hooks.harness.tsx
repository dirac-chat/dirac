// The small hooks many components share, each mounted alone in a component
// that shows nothing: the suite sets what the hook is given, calls what it
// returns, and reads what each commit held. With `strict` a hook runs under
// React's strict mode, which mounts every component twice.
import React, { ReactNode, StrictMode, useLayoutEffect } from 'react';
import { flushSync } from 'react-dom';
import { Root, createRoot } from 'react-dom/client';
import { AccountProvider } from '../src/backend/hooks';
import {
  AsyncState,
  useAsync,
  useAsyncCallback,
  useAsyncCallbackValue,
} from '../src/app/hooks/useAsyncCallback';
import { useAlive } from '../src/app/hooks/useAlive';
import { useDebounce } from '../src/app/hooks/useDebounce';
import { useDocumentFocusChange } from '../src/app/hooks/useDocumentFocusChange';
import { useElementSizeObserver } from '../src/app/hooks/useElementSizeObserver';
import { useIgnoredUsers, useIgnoredUsersKnown } from '../src/app/hooks/useIgnoredUsers';
import { useJoinedRoomId } from '../src/app/hooks/useJoinedRoomId';
import { useKeyDown } from '../src/app/hooks/useKeyDown';
import { useListFocusIndex } from '../src/app/hooks/useListFocusIndex';
import {
  ScreenSize,
  ScreenSizeProvider,
  isPhoneTouchScreen,
  useScreenSize,
  useScreenSizeContext,
} from '../src/app/hooks/useScreenSize';
import { useThrottle } from '../src/app/hooks/useThrottle';
import { useTimeoutToggle } from '../src/app/hooks/useTimeoutToggle';
import { MockBackend, MockBackendProvider, exposeMockBackend } from './support/mockBackend';
import { roomSummary } from './support/fixtures';

const OTHER = '@other:example.org';
const IGNORED = { type: 'm.ignored_user_list' };

const backend = new MockBackend({ account: '@me:example.org' });
const rooms = backend.keyed('rooms', {}, [
  roomSummary({ roomId: '!plain:example.org', name: 'Plain' }),
  roomSummary({
    roomId: '!named:example.org',
    name: 'Named',
    canonicalAlias: '#named:example.org',
  }),
  roomSummary({
    roomId: '!old:example.org',
    name: 'Replaced',
    canonicalAlias: '#moved:example.org',
    tombstoned: true,
  }),
  roomSummary({
    roomId: '!new:example.org',
    name: 'Replacement',
    canonicalAlias: '#moved:example.org',
  }),
  roomSummary({
    roomId: '!gone:example.org',
    name: 'Only replaced',
    canonicalAlias: '#gone:example.org',
    tombstoned: true,
  }),
]);
const ignored = {
  me: backend.value('accountData', IGNORED, null),
  other: backend.value('accountData', IGNORED, { ignored_users: { '@x:example.org': {} } }, OTHER),
};

/** What reached a callback, in order: which callback, and with what. */
type Heard = { by: string; args: any[] };
const heard: Heard[] = [];

/** One object per name: a callback that keeps its identity across renders. */
const perName = <T,>(make: (name: string) => T) => {
  const made = new Map<string, T>();
  return (name: string): T => {
    if (!made.has(name)) made.set(name, make(name));
    return made.get(name)!;
  };
};
/** A callback that notes its calls; the one named `fails` throws after it. */
const listener = perName((by) => (...args: unknown[]) => {
  heard.push({ by, args });
  if (by === 'fails') throw new Error('the callback failed');
});

/** The calls of an asynchronous callback, each answered by the suite. */
type Ask = {
  by: string;
  args: unknown[];
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};
const asks: Ask[] = [];
const reader = perName(
  (by) =>
    (...args: unknown[]) =>
      new Promise<unknown>((resolve, reject) => {
        asks.push({ by, args, resolve, reject });
      })
);
/** Fails before it returns a promise at all. */
const thrower = (): Promise<unknown> => {
  throw new Error('thrown at once');
};
const readerOf = (by: string): ((...args: unknown[]) => Promise<unknown>) =>
  by === 'thrower' ? thrower : reader(by);

const elementOf = perName((id) => () => document.getElementById(id));

/** The hook mounted in a component of its own. */
class Mounted<P extends object, V> {
  /** What the hook returned in each commit. */
  commits: V[] = [];

  /** The error that took the component down, if one did. */
  failure: string | undefined;

  private root: Root | undefined;

  private props!: P;

  private strict = false;

  private readonly Probe: (props: { given: P }) => ReactNode;

  private readonly wrap: (content: ReactNode, props: P) => ReactNode;

  constructor(
    useIt: (props: P) => V,
    wrap: (content: ReactNode, props: P) => ReactNode = (content) => content
  ) {
    const { commits } = this;
    this.wrap = wrap;
    this.Probe = function Probe({ given }: { given: P }) {
      const value = useIt(given);
      useLayoutEffect(() => {
        commits.push(value);
      });
      return null;
    };
  }

  get latest(): V {
    return this.commits[this.commits.length - 1];
  }

  /** Mounts the hook anew, after taking the last one down. */
  mount(props: P, strict = false) {
    this.unmount();
    this.commits.length = 0;
    this.failure = undefined;
    this.strict = strict;
    this.root = createRoot(document.createElement('div'), {
      onUncaughtError: (error) => {
        this.failure = error instanceof Error ? error.message : String(error);
      },
    });
    this.props = props;
    this.draw();
  }

  /** Renders the component again, with what changed of its props. */
  render(change: Partial<P> = {}) {
    this.props = { ...this.props, ...change };
    this.draw();
  }

  unmount() {
    this.root?.unmount();
    this.root = undefined;
  }

  private draw() {
    const { Probe } = this;
    const content = this.wrap(<Probe given={this.props} />, this.props);
    flushSync(() => this.root?.render(this.strict ? <StrictMode>{content}</StrictMode> : content));
  }
}

const withBackend = (content: ReactNode, { account }: { account?: string }) => (
  <MockBackendProvider backend={backend}>
    {account ? <AccountProvider account={account}>{content}</AccountProvider> : content}
  </MockBackendProvider>
);

type Timed = { by: string; wait?: number; immediate?: boolean };
type State = AsyncState<unknown, unknown>;

const api = {
  heard,
  asks,
  ignored,
  rooms,
  isPhoneTouchScreen,

  async: new Mounted(({ by, to }: { by: string; to: string }) =>
    useAsync<unknown, unknown, unknown[]>(readerOf(by), listener(to) as (state: State) => void)
  ),
  asyncCallback: new Mounted(({ by }: { by: string }) =>
    useAsyncCallback<unknown, unknown, unknown[]>(readerOf(by))
  ),
  asyncValue: new Mounted(({ by }: { by: string }) =>
    useAsyncCallbackValue<unknown, unknown>(readerOf(by))
  ),
  alive: new Mounted((_: { again?: number }) => useAlive()),
  listFocus: new Mounted(({ size, initial }: { size: number; initial: number }) =>
    useListFocusIndex(size, initial)
  ),
  // The options are a new object in every render, as most components pass them.
  debounce: new Mounted(({ by, wait, immediate }: Timed) =>
    useDebounce(listener(by), { wait, immediate })
  ),
  bareDebounce: new Mounted(({ by }: { by: string }) => useDebounce(listener(by))),
  throttle: new Mounted(({ by, wait, immediate }: Timed) =>
    useThrottle(listener(by), { wait, immediate })
  ),
  toggle: new Mounted((_: { again?: number }) => useTimeoutToggle()),
  focus: new Mounted(({ by }: { by: string }) => useDocumentFocusChange(listener(by))),
  keyDown: new Mounted(({ by }: { by: string }) => useKeyDown(window, listener(by))),
  size: new Mounted(({ of, by }: { of: string; by: string }) =>
    useElementSizeObserver(elementOf(of), listener(by))
  ),
  screen: new Mounted((_: { again?: number }) => useScreenSize()),
  screenContext: new Mounted(
    (_: { value?: `${ScreenSize}` }) => useScreenSizeContext(),
    (content, { value }) =>
      value ? <ScreenSizeProvider value={ScreenSize[value]}>{content}</ScreenSizeProvider> : content
  ),
  ignoredUsers: new Mounted(
    (_: { account?: string }) => ({ known: useIgnoredUsersKnown(), users: useIgnoredUsers() }),
    withBackend
  ),
  joinedRoom: new Mounted(
    ({ allRooms, room }: { allRooms: string[]; room: string }) => useJoinedRoomId(allRooms, room),
    (content) => withBackend(content, {})
  ),

  /** A state in a word: its status, and the answer or the error it carries. */
  line(state: State): string {
    if ('data' in state) return `${state.status} ${state.data}`;
    if ('error' in state) return `${state.status} ${(state.error as Error).message}`;
    return `${state.status} ${('previous' in state && state.previous) || '-'}`;
  },
  /** Forgets what was noted, for the next case. */
  clear() {
    heard.length = 0;
    asks.length = 0;
  },
  /** Gives work React or a promise put off the time to run, without a timer. */
  async settle() {
    for (let turn = 0; turn < 8; turn += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = resolve;
        channel.port2.postMessage(undefined);
      });
    }
  },
};

exposeMockBackend(backend);
declare global {
  interface Window {
    hookTests: typeof api;
  }
}
window.hookTests = api;
