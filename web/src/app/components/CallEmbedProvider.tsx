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
import { backendRuns } from '../host/ways';
import { useSelectedRoom } from '../hooks/router/useSelectedRoom';
import { useDesktopSettings } from '../hooks/useDesktopSettings';
import { useTheme } from '../hooks/useTheme';
import { CallEmbed, deleteCallLogs } from '../plugins/call/CallEmbed';
import { CallRetry } from '../plugins/call/CallRetry';
import { mediaParams, reconnectParams, startRefusal } from '../plugins/call/startParams';
import { callAttemptAtom, callEmbedAtom, callPlaceAtom, callRefusedAtom } from '../state/callEmbed';
import { useCallPreferencesAtom } from '../state/hooks/callPreferences';
import { reloadStage } from '../state/updateCarry';
import { areCallsDisabled } from '../utils/desktop';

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
  const [retry] = useState(
    () =>
      new CallRetry<CallStartParams>(
        (params) => launch.current(params),
        (attempt) => store.set(callAttemptAtom, attempt)
      )
  );
  launch.current = (params) => {
    const { deviceId, homeserver } = summary ?? {};
    if (areCallsDisabled()) throw new Error('Calls are disabled in Desktop settings.');
    if (!holder.current || !deviceId || !homeserver) throw new Error('the app is not ready');
    const { roomId } = params.room;
    store.set(callRefusedAtom, undefined);
    trouble();

    const end = (embed: CallEmbed) => {
      if (store.get(callEmbedAtom) !== embed) return;
      retry.cancel();
      store.set(callEmbedAtom, undefined);
    };
    const embed: CallEmbed = new CallEmbed({
      client,
      account,
      deviceId,
      homeserver,
      params,
      media: params.pref ?? store.get(preferencesAtom),
      theme,
      container: holder.current,
      events: {
        onConnected: () => retry.connected(roomId),
        onError: () => {
          const { error, connected, errorTitle } = embed;
          // A device that was refused is refused again: the user has to act first.
          if (error === 'permission') retry.cancel();
          else if (error) retry.failed(roomId, connected, errorTitle, mediaParams(embed));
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
          trouble(roomId, 'was cut off. You are no longer in it.');
        },
        onReconnect: () => retry.retry(reconnectParams(embed)),
        onRelayUnreachable: (port) => {
          end(embed);
          store.set(callRefusedAtom, { roomId, reason: 'relay', port });
          // The room itself says it with all there is to say.
          if (openRoomRef.current === roomId) return;
          trouble(roomId, "could not reach the Dirac server's call relay. Its room says more.");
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
  useEffect(() => running?.setTheme(theme), [running, theme]);

  const disabled = useDesktopSettings()?.callsDisabled === true;
  useEffect(() => {
    if (!disabled) return;
    retry.cancel();
    store.set(callEmbedAtom, undefined);
  }, [disabled, store, retry]);

  return (
    <CallRetryContextProvider value={retry}>
      <HolderContext.Provider value={holder}>{children}</HolderContext.Provider>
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
  const shows = useCallState(embed, ({ error, joined }) => (error ? phase !== 'retrying' : joined));

  useLayoutEffect(() => {
    const element = holder?.current;
    if (!element || !place) return undefined;
    const lay = () => {
      const { left, top, width, height } = place.getBoundingClientRect();
      // Another one at a phone's width than at a wider one.
      const origin = (element.offsetParent ?? document.body).getBoundingClientRect();
      Object.assign(element.style, {
        left: `${left - origin.left}px`,
        top: `${top - origin.top}px`,
        width: `${width}px`,
        height: `${height}px`,
      });
    };
    lay();
    const observer = new ResizeObserver(lay);
    // What moves the place without changing its size changes something around it.
    for (let one: HTMLElement | null = place; one; one = one.parentElement) observer.observe(one);
    return () => observer.disconnect();
  }, [holder, place]);

  return (
    <div
      ref={holder}
      data-call-embed-container
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        width: '100%',
        height: '100%',
        visibility: place && shows ? 'visible' : 'hidden',
      }}
    />
  );
}
