import { useCallback, useEffect, useRef } from 'react';
import { useStore } from 'jotai';
import { useLocation, useNavigate } from 'react-router-dom';
import type { BackendError } from '../../backend/client';
import type { AccountSummary, RoomSummary, Session } from '../../backend/protocol.gen';
import type { KeyedStore, StreamStatus, StreamStore, ValueStore } from '../../backend/replica';
import { useAppBackend } from '../components/BackendLoader';
import { AppBackend, accountOpening, pickActiveAccount, showableAccount } from '../state/backend';
import { showInCallChatAtom } from '../state/callEmbed';
import { chooseRoom } from '../state/leftRoom';
import {
  AccountDestination,
  AccountPlace,
  AccountView,
  SwitchOutcome,
  destinationPath,
  dropPendingSwitch,
  endPendingSwitch,
  reportSwitchFailure,
  samePath,
  setAccountRecovery,
  startPendingSwitch,
  switchState,
  waitForSwitch,
} from '../state/accountSwitch';
import { threadOfMessage } from '../state/messagePlace';
import { readNavToActivePath } from '../state/navToActivePath';
import { ScreenSize, useScreenSizeContext } from './useScreenSize';
import { BACKUP_DISABLED_EVENT, KEY_BACKUP_EVENT } from '../features/recovery/backupChoice';
import { AccountDataEvent } from '../../types/matrix/accountData';

export type { AccountDestination, SwitchOutcome } from '../state/accountSwitch';

/**
 * How long a switch waits for an account to have its rooms on hand. An
 * account that syncs in the background has them at once; one that is still
 * restoring after this is not switched to, and the open account stays.
 */
const READY_WAIT_MS = 8000;

/**
 * How long one asked for by a notification does: the tap may have started the
 * app, which on a slow phone is itself still getting ready.
 */
const NOTIFIED_WAIT_MS = 30_000;

/** How long the switch waits for the client to show the account. */
const SHOWN_WAIT_MS = 5000;

// One for the whole app: any switch supersedes one still on its way, from
// whichever component it came, and lets go of what it opened at once.
let latest = 0;
let abortLatest: (() => void) | undefined;

const unavailable = (summary: AccountSummary | undefined, account: string): SwitchOutcome => ({
  status: 'failed',
  reason: summary ? 'unavailable' : 'unknown',
  message: summary
    ? `${summary.userId ?? account} cannot be opened now.`
    : `${account} is not on this device.`,
});

/**
 * What the rail shows of an account that is not on the screen: kept open for
 * every signed-in account (its session for its mark, its rooms and spaces
 * for its tiles and counts, its saved space order and folders), and what else
 * its client waits for before it shows (`useListsKnown`): Back and Forward
 * show another account at once, without the wait of a switch.
 */
const railStores = (backend: AppBackend, summary: AccountSummary) => {
  const { replica } = backend;
  const { account, signIn } = summary;
  const session = replica.store('session', {}, account, signIn);
  const rooms = replica.store('rooms', {}, account, signIn);
  const spaces = replica.store('spaces', {}, account, signIn);
  const order = replica.store(
    'accountData',
    { type: AccountDataEvent.CinnySpaces },
    account,
    signIn
  );
  const pinned = replica.store(
    'accountData',
    { type: AccountDataEvent.DiracPinnedRooms },
    account,
    signIn
  );
  const all: StreamStore[] = [session, rooms, spaces, order, pinned];
  return { session, rooms, spaces, all };
};

/**
 * What the client of an account reads before it shows anything, beyond what
 * the rail keeps: opened for the account a switch goes to, and let go as
 * soon as that switch is over or loses.
 */
const clientStores = (backend: AppBackend, summary: AccountSummary): StreamStore[] => {
  const { replica } = backend;
  const { account, signIn } = summary;
  return [
    replica.store('typingRooms', {}, account, signIn),
    replica.store('keyBackup', {}, account, signIn),
    replica.store('accountData', { type: KEY_BACKUP_EVENT }, account, signIn),
    replica.store('accountData', { type: BACKUP_DISABLED_EVENT }, account, signIn),
  ];
};

/** What the client of an account waits for beside its rooms and spaces (`useListsKnown`). */
const orderStores = ({ replica }: AppBackend, { account, signIn }: AccountSummary): StreamStore[] =>
  [AccountDataEvent.CinnySpaces, AccountDataEvent.DiracPinnedRooms].map((type) =>
    replica.store('accountData', { type }, account, signIn)
  );

/**
 * Whether an account's rooms are on hand: also while their stream, which
 * ended with an error, opens again. What it brought before is still held.
 * Not once the account itself ended it (`cancelled`), as when its cache is
 * cleared: the rooms held are then those from before.
 */
export const roomsOnHand = (
  status: StreamStatus,
  count: number,
  error: BackendError | undefined
): boolean =>
  status === 'ready' || (status !== 'loading' && count > 0 && error?.code !== 'cancelled');

/** Whether the client of an account has what it waits for before it shows anything. */
const clientKnown = (
  session: ValueStore<Session>,
  rooms: KeyedStore<RoomSummary>,
  spaces: StreamStore,
  order: readonly StreamStore[]
): boolean => {
  const value = session.get();
  return (
    !!value?.homeserver &&
    roomsOnHand(rooms.status, rooms.size, rooms.error) &&
    spaces.status !== 'loading' &&
    order.every((store) => store.status !== 'loading') &&
    (value.roomListLoaded || rooms.size > 0)
  );
};

/** Whether the client of an account shows at once, with no loading screen before it. */
export const showsAtOnce = (backend: AppBackend, summary: AccountSummary): boolean => {
  const { session, rooms, spaces } = railStores(backend, summary);
  return clientKnown(session, rooms, spaces, orderStores(backend, summary));
};

type Wait = 'ready' | 'invalid' | 'timeout' | 'aborted';

/**
 * Waits until `ready`, until the account stops being the one asked for
 * (signed out, removed, cleared, signed in again), until `ms` pass, or until
 * `signal` says a newer switch took over.
 */
const waitFor = (
  backend: AppBackend,
  checkAccount: () => 'ready' | 'invalid' | undefined,
  stores: StreamStore[],
  ms: number,
  signal: { aborted: boolean; onAbort?: () => void }
): Promise<Wait> =>
  new Promise((resolve) => {
    const check = (): Wait | undefined => {
      if (signal.aborted) return 'aborted';
      return checkAccount();
    };
    const first = check();
    if (first) {
      resolve(first);
      return;
    }
    const stops: Array<() => void> = [];
    let timer = 0;
    const done = (result: Wait) => {
      window.clearTimeout(timer);
      stops.forEach((stop) => stop());
      // eslint-disable-next-line no-param-reassign
      signal.onAbort = undefined;
      resolve(result);
    };
    const recheck = () => {
      const result = check();
      if (result) done(result);
    };
    [...stores, backend.accounts].forEach((store) => stops.push(store.subscribe(recheck)));
    // eslint-disable-next-line no-param-reassign
    signal.onAbort = () => done('aborted');
    timer = window.setTimeout(() => done('timeout'), ms);
  });

const accountView = (
  summary: AccountSummary,
  rail: ReturnType<typeof railStores>,
  mobile: boolean
): AccountView => ({
  rooms: { get: rail.rooms.get, all: rail.rooms.all },
  spaces: rail.spaces.all(),
  savedPath: (navId) => readNavToActivePath(summary.account, navId),
  mobile,
});

/**
 * Keeps what the rail shows of every other signed-in account open (see
 * `railStores`), and only that: a switch opens the rest for its target.
 */
export const useWarmAccounts = (accounts: readonly AccountSummary[], shown?: string) => {
  const backend = useAppBackend();
  const key = accounts
    .filter((summary) => summary.account !== shown && showableAccount(summary))
    .map((summary) => `${summary.account}\n${summary.signIn ?? ''}`)
    .sort()
    .join('\n\n');
  useEffect(() => {
    if (!key) return undefined;
    const held = key.split('\n\n').flatMap((entry) => {
      const [account, signIn] = entry.split('\n');
      const summary = backend.accounts.get(account);
      if (!summary || summary.signIn !== (signIn || undefined)) return [];
      const stores = railStores(backend, summary).all;
      stores.forEach((store) => backend.replica.retain(store));
      return stores;
    });
    return () => held.forEach((store) => backend.replica.release(store));
  }, [backend, key]);
};

/**
 * The one way to open an account at a destination: the rail, Add Account,
 * notification clicks and links into another account all use it.
 *
 * `switchTo(account, destination)` makes `account` (an MXID, as in
 * `AccountSummary.account`) the open account and opens `destination` in it,
 * at an address worked out from that account's own rooms and spaces. The
 * account already open is opened at the destination without a switch.
 *
 * The account that is open stays on the screen until the other one has its
 * rooms on hand; then both the account and the address change in one
 * render. An account needing attention opens its recovery dialog. One that
 * does not get ready in time leaves the open account in place and says so.
 * Several switches in a row, or the user going elsewhere meanwhile: the last
 * one wins, the others resolve as `superseded` and leave nothing behind.
 * Which account opens next time is recorded only once it is on the screen.
 * `replace` replaces the current history entry instead of adding one.
 *
 * Works anywhere below the router, also outside the signed-in pages (the
 * sign-in pages after Add Account).
 */
/**
 * The key of the history entry the browser is on, as the router keeps it in
 * the entry's state: read when asked, not from a render. A switch asked for
 * from a page that has gone since (Add Account's dialog, closed over the
 * page under it before the new account is ready) still sees where the user
 * is now. `fallback` where the entry has no key of the router's (the first
 * one), which is then the rendered location's.
 */
const entryKey = (fallback: string): string => {
  const state = window.history.state as { key?: unknown } | null;
  return typeof state?.key === 'string' ? state.key : fallback;
};

type SwitchOptions = {
  replace?: boolean;
  /** A notification asked for it. */
  notified?: boolean;
  /** Resumes a held Back or Forward navigation after its account is ready. */
  history?: { signIn: string | undefined; proceed: () => void };
};

export const useSwitchAccount = () => {
  const backend = useAppBackend();
  const atoms = useStore();
  const navigate = useNavigate();
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const location = useLocation();
  const here = useRef({ path: '', key: '' });
  here.current = {
    path: location.pathname + location.search + location.hash,
    key: location.key,
  };

  const attemptSwitch = useCallback(
    async (
      account: string,
      destination: AccountDestination,
      options?: SwitchOptions
    ): Promise<SwitchOutcome> => {
      latest += 1;
      const attempt = latest;
      abortLatest?.();
      // A switch still on its way is dropped at once: the open account
      // stays until this one is ready.
      dropPendingSwitch();
      setAccountRecovery(undefined);
      const signal: { aborted: boolean; onAbort?: () => void } = { aborted: false };
      const abort = () => {
        signal.aborted = true;
        signal.onAbort?.();
      };
      abortLatest = abort;
      const arrived = waitForSwitch(abort);
      const currentKey = () => (options?.history ? here.current.key : entryKey(here.current.key));
      const superseded = () => signal.aborted || attempt !== latest;
      const wait = options?.notified ? NOTIFIED_WAIT_MS : READY_WAIT_MS;
      const deadline = performance.now() + wait;
      let held: StreamStore[] = [];
      let known: (() => void) | undefined;
      const choose = () => {
        known ??= chooseRoom(
          account,
          destination.kind === 'room' || destination.kind === 'message'
            ? destination.roomId
            : undefined
        );
      };
      // The room on the screen stays usable for the longer wait.
      if (!options?.notified) choose();
      try {
        const first = backend.accounts.get(account);
        const signIn = options?.history?.signIn ?? first?.signIn;
        const matchesSignIn = (one: AccountSummary) =>
          signIn === undefined ||
          one.signIn === signIn ||
          (one.signIn === undefined && accountOpening(one) === 'waiting');
        if (!first || !matchesSignIn(first)) {
          return unavailable(first, account);
        }
        const sameAccount = () => {
          const now =
            backend.accounts.get(account) ??
            (first.phase === 'pending'
              ? backend.accounts.all().find((summary) => summary.slot === first.slot)
              : undefined);
          if (now?.slot !== first.slot || !matchesSignIn(now)) {
            return undefined;
          }
          return now;
        };
        const unavailableOrRecovery = (): SwitchOutcome => {
          const now = sameAccount();
          const opening = now && accountOpening(now);
          if (now && opening !== 'waiting' && opening !== 'ready') {
            setAccountRecovery({
              seq: attempt,
              account: now.account,
              signIn: now.signIn,
              slot: now.slot,
              fromKey: currentKey(),
            });
            return { status: 'attention' };
          }
          return unavailable(backend.accounts.get(account), account);
        };
        if (accountOpening(first) === 'waiting') {
          const started = await waitFor(
            backend,
            () => {
              const now = sameAccount();
              if (!now) return 'invalid';
              const opening = accountOpening(now);
              if (opening === 'waiting') return undefined;
              return opening === 'ready' ? 'ready' : 'invalid';
            },
            [],
            wait,
            signal
          );
          if (superseded()) return { status: 'superseded' };
          if (started !== 'ready') return unavailableOrRecovery();
        }

        const summary = sameAccount();
        if (!summary || !showableAccount(summary)) return unavailableOrRecovery();
        const open = pickActiveAccount(backend.accounts.all(), backend.lastActive)?.account;
        const switching = open !== summary.account;
        const rail = railStores(backend, summary);
        const client = switching ? clientStores(backend, summary) : [];
        const order = switching ? orderStores(backend, summary) : [];
        held = [...rail.all, ...client, ...order];
        held.forEach((store) => backend.replica.retain(store));
        const { session, rooms, spaces } = rail;
        const ready = switching
          ? () => clientKnown(session, rooms, spaces, order)
          : () => rooms.status !== 'loading' && spaces.status !== 'loading';
        const stillShowable = () => {
          const now = sameAccount();
          return now?.signIn === summary.signIn && showableAccount(now);
        };
        const waited = await waitFor(
          backend,
          () => {
            if (!stillShowable()) return 'invalid';
            return ready() ? 'ready' : undefined;
          },
          held,
          Math.max(0, deadline - performance.now()),
          signal
        );
        if (superseded()) return { status: 'superseded' };
        if (waited === 'invalid' || (waited === 'timeout' && switching)) {
          return unavailableOrRecovery();
        }
        choose();
        let place: AccountPlace;
        if (destination.kind === 'message') {
          const { roomId, eventId } = destination;
          const threadId = await threadOfMessage(
            (id) =>
              backend.replica.client.request(
                'event.raw',
                { roomId, eventId: id },
                summary.account,
                { signIn: summary.signIn }
              ),
            eventId
          );
          if (superseded()) return { status: 'superseded' };
          place = { kind: 'room', roomId, eventId, threadId };
        } else place = destination;
        // Checked again right before the address changes.
        if (!stillShowable()) return unavailableOrRecovery();
        const target = summary.account;
        const path = destinationPath(accountView(summary, rail, mobile), place);
        const state = switchState(target, summary.signIn);
        if (place.kind === 'room' && (place.eventId || place.threadId)) {
          atoms.set(showInCallChatAtom, rooms.get(place.roomId));
        }
        arrived();
        if (!switching) {
          const replace = options?.replace || samePath(path, here.current.path);
          if (options?.history) options.history.proceed();
          else navigate(path, { replace, state, flushSync: true });
          return { status: 'opened', account: target, path };
        }
        const shown = await new Promise<boolean>((resolve) => {
          // A navigation that never happens (a page held it back) leaves
          // the open account as it is.
          const timer = window.setTimeout(() => endPendingSwitch(attempt, false), SHOWN_WAIT_MS);
          startPendingSwitch({
            seq: attempt,
            account: target,
            signIn: summary.signIn,
            path,
            fromKey: currentKey(),
            settle: (ok) => {
              window.clearTimeout(timer);
              resolve(ok);
            },
          });
          // The account and the address change in the same render, which
          // the router commits before it returns.
          if (options?.history) options.history.proceed();
          else navigate(path, { replace: options?.replace, state, flushSync: true });
        });
        if (!shown || attempt !== latest) return { status: 'superseded' };
        return { status: 'opened', account: target, path };
      } finally {
        arrived();
        known?.();
        held.forEach((store) => backend.replica.release(store));
        if (attempt === latest) abortLatest = undefined;
      }
    },
    [backend, atoms, navigate, mobile]
  );

  return useCallback(
    async (
      account: string,
      destination: AccountDestination,
      options?: SwitchOptions
    ): Promise<SwitchOutcome> => {
      const outcome = await attemptSwitch(account, destination, options);
      // Said where the user clicked: the rail shows the last failure.
      if (outcome.status === 'failed') reportSwitchFailure(outcome.message);
      else if (outcome.status !== 'superseded') reportSwitchFailure(undefined);
      return outcome;
    },
    [attemptSwitch]
  );
};

/** What `useSwitchAccount` returns. */
export type SwitchAccount = ReturnType<typeof useSwitchAccount>;
