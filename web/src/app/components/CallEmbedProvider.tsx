import React, {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  CallEmbedContextProvider,
  CallEmbedRefContextProvider,
  CallRetryContextProvider,
  CallStartParams,
  createCallEmbed,
  reconnectParams,
  useCallTeardown,
  useCallConnected,
  useCallEmbedRef,
  useCallError,
  useCallJoined,
  useCallThemeSync,
} from '../hooks/useCallEmbed';
import { callAttemptAtom, callChatAtom, callEmbedAtom, callRefusedAtom } from '../state/callEmbed';
import { CallEmbed, forgetCallLogs } from '../plugins/call';
import { CallRetry } from '../plugins/call/CallRetry';
import { useAccount, useBackend, useStreamItem } from '../../backend/hooks';
import { mediaParams, startRefusal } from '../plugins/call/startParams';
import { ThemeKind, useTheme } from '../hooks/useTheme';
import { useRoomSummary } from '../hooks/useRooms';
import { ReadFailuresContext } from '../features/room/NoticeToasts';
import { ReplacedInCall } from '../features/replaced-identity';
import { useSelectedRoom } from '../hooks/router/useSelectedRoom';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import { useDesktopSettings } from '../hooks/useDesktopSettings';
import { usePageCovered } from '../utils/pageCover';
import { nameInWords } from '../utils/nameInWords';

/** Whether the page on the screen is the call's, and shows it. */
const CallVisibleContext = createContext(false);

/** The one place among the page's failures where a call's trouble is told. */
const CALL_TROUBLE = 'call';

const CALL_STARTUP_TIMEOUT_MS = 15_000;
const noop = () => undefined;

function CallUtils({ embed }: { embed: CallEmbed }) {
  const setCallEmbed = useSetAtom(callEmbedAtom);

  useCallThemeSync(embed);
  useCallTeardown(
    embed,
    useCallback(() => {
      setCallEmbed(undefined);
    }, [setCallEmbed])
  );

  return null;
}

type CallEmbedProviderProps = {
  children?: ReactNode;
};
export function CallEmbedProvider({ children }: CallEmbedProviderProps) {
  const callEmbed = useAtomValue(callEmbedAtom);
  const setCallEmbed = useSetAtom(callEmbedAtom);
  const callEmbedRef = useRef<HTMLDivElement>(null);
  const joined = useCallJoined(callEmbed);
  const callError = useCallError(callEmbed);
  const connected = useCallConnected(callEmbed);
  const callAttempt = useAtomValue(callAttemptAtom);
  const setCallAttempt = useSetAtom(callAttemptAtom);
  const client = useBackend();
  const account = useAccount();
  const summary = useStreamItem('accounts', {}, undefined, account);
  const theme = useTheme();

  // A call that goes without the user's doing says so wherever they are: its bar and its
  // view are gone, and nothing else would tell that nobody hears them any more.
  const report = useContext(ReadFailuresContext);
  const callRoomName = useRef<string>(undefined);
  callRoomName.current = useRoomSummary(callEmbed?.roomId ?? '')?.name;
  const tellTrouble = useCallback(
    (what: string) => {
      const name = callRoomName.current;
      report(CALL_TROUBLE, {
        message: `The call${name ? ` in ${nameInWords(name)}` : ''} ${what}`,
      });
    },
    [report]
  );

  // Starts (or, on a retry, replaces) the embed for a call. Kept in a ref so the retry
  // controller, created once, always uses the current account, theme and container.
  const setCallRefused = useSetAtom(callRefusedAtom);
  const launchRef = useRef<(params: CallStartParams) => void>(undefined);
  // The start last tried, for the user who joins all the same (`ReplacedInCall`).
  const lastStart = useRef<CallStartParams>(undefined);
  launchRef.current = (params) => {
    lastStart.current = params;
    const container = callEmbedRef.current;
    if (!container) {
      throw new Error('Failed to start call, No embed container element found!');
    }
    if (!summary?.deviceId || !summary.homeserver) {
      throw new Error('Failed to start call: the account is not ready');
    }
    const identity = {
      account,
      userId: summary.userId ?? account,
      deviceId: summary.deviceId,
      homeserver: summary.homeserver,
    };
    const themeKind = theme.kind === ThemeKind.Dark ? 'dark' : 'light';
    setCallRefused(undefined);
    report(CALL_TROUBLE);
    // The previous attempt's driver stops before the next one starts.
    setCallEmbed(undefined);
    // Held before the call's stream opens, so that no newer build takes over
    // in between (released with the call, below).
    client.hold(true);
    try {
      setCallEmbed(createCallEmbed(client, identity, params, themeKind, container));
    } catch (error) {
      client.hold(false);
      throw error;
    }
  };
  const [callRetry] = useState(
    () => new CallRetry<CallStartParams>((params) => launchRef.current?.(params), setCallAttempt)
  );

  // A call is the account's: leaving the client (signing out, signing
  // another account in, switching) leaves it, as the page reload that ended
  // a session did in v1.9.3. The embed outlives this provider otherwise.
  useEffect(
    () => () => {
      setCallEmbed(undefined);
    },
    [setCallEmbed]
  );

  // Element Call's logs of an earlier run (one that ended with the app, which
  // removes them after a call) go at the start.
  useEffect(() => {
    forgetCallLogs();
  }, []);

  // A newer version of the app, opened in another tab during a call, waits
  // for the call to end before it takes over from this one.
  const inCall = callEmbed !== undefined;
  useEffect(() => {
    if (!inCall) return undefined;
    client.hold(true);
    return () => client.hold(false);
  }, [client, inCall]);

  // A call that ends, however it ends, is no longer retried.
  useEffect(() => {
    if (!callEmbed) callRetry.cancel();
  }, [callEmbed, callRetry]);
  useEffect(() => () => callRetry.cancel(), [callRetry]);
  useEffect(() => {
    if (callEmbed && connected) callRetry.connected(callEmbed.roomId);
  }, [callEmbed, connected, callRetry]);
  // EC's Reconnect, from its error page, is a new embed: the old frame goes with its capture.
  useEffect(
    () => callEmbed?.onReconnect(() => callRetry.retry(reconnectParams(callEmbed))),
    [callEmbed, callRetry]
  );
  useEffect(() => {
    if (!callEmbed || !callError) return;
    if (callError === 'permission') {
      callRetry.cancel();
      return;
    }
    const title = callEmbed.errorTitle ?? (callError === 'timeout' ? 'Timed out' : undefined);
    // The next attempt starts as the user left this one, above all muted.
    callRetry.failed(callEmbed.roomId, callEmbed.connected, title, mediaParams(callEmbed));
  }, [callEmbed, callError, callRetry]);

  const selectedRoom = useSelectedRoom();
  const chat = useAtomValue(callChatAtom);
  const screenSize = useScreenSizeContext();

  const chatOnlyView = chat && screenSize !== ScreenSize.Desktop;

  // The Disable Calls kill switch must end a call that is already running,
  // not just block new ones — WebRTC keeps streaming from the real IP until
  // the embed is torn down. The atom write disposes the embed.
  const callsDisabled = useDesktopSettings()?.callsDisabled;
  useEffect(() => {
    if (callEmbed && callsDisabled) {
      setCallEmbed(undefined);
    }
  }, [callEmbed, callsDisabled, setCallEmbed]);

  useEffect(() => {
    if (!callEmbed) return undefined;

    let startupTimer: number | null = null;
    let removeReadyListener: () => void = noop;
    let removePreparingErrorListener: () => void = noop;
    let settled = false;
    const clearStartup = () => {
      if (settled) return;
      settled = true;
      if (startupTimer !== null) {
        window.clearTimeout(startupTimer);
      }
      removeReadyListener();
      removePreparingErrorListener();
    };

    const failStartup = (told = false) => {
      if (settled) return;
      clearStartup();
      if (!told) tellTrouble('could not start. Try again in a moment.');
      setCallEmbed(undefined);
    };

    removeReadyListener = callEmbed.onReady(() => {
      clearStartup();
    });
    removePreparingErrorListener = callEmbed.onPreparingError((error) => {
      // One call per account: a call in another window goes on, and this
      // one is not retried. An answer to a call that is over says so in
      // the room, whose card is gone.
      const reason = startRefusal(error, callEmbed.answering !== undefined);
      if (reason) setCallRefused({ roomId: callEmbed.roomId, reason });
      failStartup(reason !== undefined);
    });
    callEmbed.permissionReady.then((allowed) => {
      if (!allowed) clearStartup();
      else if (!settled) {
        startupTimer = window.setTimeout(() => failStartup(), CALL_STARTUP_TIMEOUT_MS);
      }
    });

    return () => {
      clearStartup();
    };
  }, [callEmbed, setCallEmbed, setCallRefused, tellTrouble]);

  useEffect(
    () =>
      callEmbed?.onLost((error) => {
        // The user left the room, or was removed from it: the call went with it.
        if (error.code === 'bad_request') return;
        tellTrouble('was cut off. You are no longer in it.');
      }),
    [callEmbed, tellTrouble]
  );

  // The Dirac server's call relay is out of reach from this device: the call
  // ends, is not retried, and the call view says why. Left properly once it
  // has sent its membership, so that nobody sees it linger.
  useEffect(
    () =>
      callEmbed?.onRelayUnreachable((port) => {
        callRetry.cancel();
        setCallRefused({ roomId: callEmbed.roomId, reason: 'relay', port });
        if (callEmbed.connected) callEmbed.hangup();
        else setCallEmbed(undefined);
      }),
    [callEmbed, callRetry, setCallEmbed, setCallRefused]
  );

  // A failed EC shows its own error page (details, Reconnect, Close), which must be seen,
  // except while it is being retried.
  const retrying = callAttempt?.roomId === callEmbed?.roomId && callAttempt?.phase === 'retrying';
  const covered = usePageCovered();
  const callVisible =
    callEmbed &&
    !covered &&
    callEmbed.call.account === account &&
    selectedRoom === callEmbed.roomId &&
    (joined || callError) &&
    !retrying &&
    !chatOnlyView;

  return (
    <CallEmbedContextProvider value={callEmbed}>
      {callEmbed && <CallUtils embed={callEmbed} />}
      <CallRetryContextProvider value={callRetry}>
        <CallEmbedRefContextProvider value={callEmbedRef}>
          <CallVisibleContext.Provider value={!!callVisible}>
            {children}
            <ReplacedInCall
              onJoin={() => lastStart.current && callRetry.start(lastStart.current)}
            />
          </CallVisibleContext.Provider>
        </CallEmbedRefContextProvider>
      </CallRetryContextProvider>
    </CallEmbedContextProvider>
  );
}

/**
 * Where the frame of the account's call is, shown or not, for as long as the
 * client is: the call's provider puts the frame in it, and the call view lays
 * it over itself (`useCallEmbedPlacementSync`). It is rendered once, by the
 * client's layout, in the page's own layer: beside the layers, a phone's page
 * lies over it. It must stay the same element while a call runs, since a
 * frame that is moved in the document loads again.
 */
export function CallFrame() {
  const callEmbedRef = useCallEmbedRef();
  const visible = useContext(CallVisibleContext);
  const phone = useScreenSizeContext() === ScreenSize.Mobile;

  return (
    <div
      data-call-embed-container
      style={{
        visibility: visible ? undefined : 'hidden',
        // In a phone's page layer, or in the window, as the call view's own
        // offsets are.
        position: phone ? 'absolute' : 'fixed',
        top: 0,
        left: 0,
        width: '100%',
        height: '50%',
      }}
      ref={callEmbedRef}
    />
  );
}
