import React, {
  ReactNode,
  RefObject,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useAtomValue, useStore } from 'jotai';
import { useAccount, useBackend, useStreamItem } from '../../backend/hooks';
import {
  COULD_NOT_START,
  CallRetryContextProvider,
  CallStartParams,
  useCallAttempt,
  useCallEmbed,
  useCallState,
  useCallTrouble,
} from '../hooks/useCallEmbed';
import { ReplacedInCall } from '../features/replaced-identity';
import { backendRuns } from '../host/ways';
import { useSelectedRoom } from '../hooks/router/useSelectedRoom';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import { useDesktopSettings } from '../hooks/useDesktopSettings';
import { useOngoingCall } from '../hooks/useOngoingCall';
import { useTheme } from '../hooks/useTheme';
import { calls } from '../features/call/build/element';
import { deleteCallLogs } from '../plugins/call/callLogs';
import { CallRetry } from '../plugins/call/CallRetry';
import type { RunningCall } from '../plugins/call/running';
import {
  askAgain,
  nextAttemptParams,
  reconnectParams,
  startRefusal,
} from '../plugins/call/startParams';
import { callAttemptAtom, callEmbedAtom, callPlaceAtom, callRefusedAtom } from '../state/callEmbed';
import { useCallPreferencesAtom } from '../state/hooks/callPreferences';
import { reloadStage } from '../state/updateCarry';
import { areCallsDisabled } from '../utils/desktop';
import { usePageCovered } from '../utils/pageCover';

const HolderContext = createContext<RefObject<HTMLDivElement | null> | undefined>(undefined);

/**
 * Asks before the page is closed or loaded again during a call, which would
 * end it. An update's own reload asks nothing, and the apps' windows close as
 * they always do.
 */
function useAskToStay(calling: boolean) {
  useEffect(() => {
    if (!calling || backendRuns() === 'app') return undefined;
    const ask = (event: BeforeUnloadEvent) => {
      if (!reloadStage()) event.preventDefault();
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [calling]);
}

/** A newer build of the app, opened in another tab, takes over from this one once the call is over. */
function useHoldNewerBuilds(calling: boolean) {
  const client = useBackend();
  useEffect(() => {
    if (!calling) return undefined;
    client.hold(true);
    return () => client.hold(false);
  }, [client, calling]);
}

/** Runs the one call this window can be in, for the account that is open. */
export function CallEmbedProvider({ children }: { children: ReactNode }) {
  const store = useStore();
  const client = useBackend();
  const account = useAccount();
  const summary = useStreamItem('accounts', {}, undefined, account);
  const theme = useTheme().kind;
  const preferencesAtom = useCallPreferencesAtom();
  const trouble = useCallTrouble();
  const openRoom = useSelectedRoom();
  const openRoomRef = useRef(openRoom);
  openRoomRef.current = openRoom;
  const holder = useRef<HTMLDivElement>(null);

  // The tries outlive a render; each starts a frame with what is so by then.
  const launch = useRef<(params: CallStartParams) => void>(() => undefined);
  /** The last try, for a user who joins all the same. */
  const last = useRef<CallStartParams>(undefined);
  const [retry] = useState(
    () =>
      new CallRetry<CallStartParams>(
        (params) => {
          // From before the backend is asked, so that no newer build comes in between.
          client.hold(true);
          try {
            launch.current(params);
          } finally {
            if (!store.get(callEmbedAtom)) client.hold(false);
          }
        },
        (attempt) => store.set(callAttemptAtom, attempt)
      )
  );
  launch.current = (params) => {
    last.current = params;
    const { userId = account, deviceId, homeserver } = summary ?? {};
    if (areCallsDisabled()) {
      throw new Error('Calls are turned off in Settings, under Desktop App.');
    }
    if (!holder.current || !deviceId || !homeserver) throw new Error('the app is not ready');
    const { roomId } = params.room;
    store.set(callRefusedAtom, undefined);
    trouble();

    const end = (embed: RunningCall) => {
      if (store.get(callEmbedAtom) !== embed) return;
      retry.cancel();
      store.set(callEmbedAtom, undefined);
    };
    // A phone call holds whatever call the user is in, until the shell says otherwise.
    const held = store.get(callEmbedAtom)?.control.held;
    // The try before lets go of the devices and of the backend before the next one asks for
    // them. Nobody sees it gone in between, unless no next one comes of this.
    store.set(callEmbedAtom, undefined);
    const embed: RunningCall = calls.start({
      client,
      account,
      userId,
      deviceId,
      homeserver,
      params,
      media: params.pref ?? store.get(preferencesAtom),
      theme,
      held,
      container: holder.current,
      events: {
        onConnected: () => retry.connected(roomId),
        onError: () => {
          const { error, connected, errorTitle } = embed;
          if (!error) return;
          const title = errorTitle ?? (error === 'timeout' ? 'Timed out' : undefined);
          retry.failed(roomId, connected, title, nextAttemptParams(embed));
        },
        onNotStarted: (error) => {
          end(embed);
          const reason = startRefusal(error, params.answering !== undefined);
          if (reason) store.set(callRefusedAtom, { roomId, reason });
          else trouble(roomId, COULD_NOT_START);
        },
        onCutOff: ({ code }) => {
          end(embed);
          // `bad_request` is the end of the account's place in the room, which it knows of.
          if (embed.leaving || code === 'bad_request') return;
          trouble(
            roomId,
            (room) => `You were disconnected from the call${room ? ` in ${room}` : ''}.`
          );
        },
        onReconnect: () => retry.retry(reconnectParams(embed)),
        onRelayUnreachable: (port) => {
          retry.cancel();
          // One that others see in the call says goodbye to them.
          if (embed.connected) embed.hangup();
          else end(embed);
          store.set(callRefusedAtom, { roomId, reason: 'relay', port });
          // The room itself says it with all there is to say.
          if (openRoomRef.current === roomId) return;
          trouble(
            roomId,
            (room) => `Dirac couldn’t reach the call relay. Open ${room ?? 'the room'} for details.`
          );
        },
        onClosed: () => end(embed),
      },
    });
    store.set(callEmbedAtom, embed);
  };

  // The call is the account's: it ends with it, and with the client.
  useEffect(() => {
    if (!store.get(callEmbedAtom)) deleteCallLogs();
    return () => {
      retry.cancel();
      store.set(callEmbedAtom, undefined);
    };
  }, [account, store, retry]);

  const running = useCallEmbed();
  useAskToStay(running !== undefined);
  useHoldNewerBuilds(running !== undefined);
  useEffect(() => running?.setTheme(theme), [running, theme]);
  useOngoingCall();

  const disabled = useDesktopSettings()?.callsDisabled === true;
  useEffect(() => {
    if (!disabled) return;
    retry.cancel();
    store.set(callEmbedAtom, undefined);
  }, [disabled, store, retry]);

  return (
    <CallRetryContextProvider value={retry}>
      <HolderContext.Provider value={holder}>{children}</HolderContext.Provider>
      {running && calls.Sounds && <calls.Sounds key={running.roomId} call={running} />}
      <ReplacedInCall onJoin={() => last.current && retry.start(askAgain(last.current))} />
    </CallRetryContextProvider>
  );
}

/**
 * The element the call's frame lives in, whichever room is open: moved in the
 * page the frame would load again. It lies over the place the open room has
 * for its call, and is only hidden while there is none, so the call goes on.
 */
export function CallFrame() {
  const holder = useContext(HolderContext);
  const embed = useCallEmbed();
  const place = useAtomValue(callPlaceAtom);
  const phase = useCallAttempt(embed?.roomId)?.phase;
  // Element Call shows while it is in the call, and its error page once
  // nothing is tried any more. Of a call it left by itself nothing shows.
  const there = useCallState(embed, ({ error, joined }) => joined || error !== undefined);
  // The settings lie over the page, which is only hidden under them.
  const covered = usePageCovered();
  const shows = there && phase !== 'retrying' && !covered && place !== null;
  const phone = useScreenSizeContext() === ScreenSize.Mobile;

  useLayoutEffect(() => {
    const element = holder?.current;
    if (!element || !place) return undefined;
    const lay = () => {
      const { left, top, width, height } = place.getBoundingClientRect();
      // Another one at a phone's width than at a wider one.
      const origin = (element.offsetParent ?? document.body).getBoundingClientRect();
      Object.assign(element.style, {
        // In whole pixels: between two the pictures in it would be drawn blurred.
        left: `${Math.round(left - origin.left)}px`,
        top: `${Math.round(top - origin.top)}px`,
        width: `${Math.round(width)}px`,
        height: `${Math.round(height)}px`,
      });
    };
    lay();
    const observer = new ResizeObserver(lay);
    // What moves the place without changing its size changes something around it.
    for (let one: HTMLElement | null = place; one; one = one.parentElement) observer.observe(one);
    return () => observer.disconnect();
  }, [holder, place, phone]);

  return (
    <div
      ref={holder}
      data-call-embed-container
      style={{
        // A phone's page is a layer that slides aside with what is on it.
        position: phone ? 'absolute' : 'fixed',
        left: 0,
        top: 0,
        width: '100%',
        height: '100%',
        // Not `visible`, which would show it in a page that is hidden itself.
        visibility: shows ? undefined : 'hidden',
      }}
    />
  );
}
