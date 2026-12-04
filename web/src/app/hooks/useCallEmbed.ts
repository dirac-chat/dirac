import {
  createContext,
  RefObject,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import { useAtomValue } from 'jotai';
import {
  CallEmbed,
  CallIdentity,
  ElementCallThemeKind,
  ElementWidgetActions,
  useClientWidgetApiEvent,
} from '../plugins/call';
import { ThemeKind, useTheme } from './useTheme';
import { callAttemptAtom } from '../state/callEmbed';
import { useResizeObserver } from './useResizeObserver';
import { CallControlState } from '../plugins/call/CallControlState';
import type { CallErrorReason } from '../plugins/call/CallTeardown';
import { CallAttempt, CallRetry, getCallAttemptMessage } from '../plugins/call/CallRetry';
import { CallPreferences } from '../state/callPreferences';
import { areCallsDisabled } from '../utils/desktop';
import type { BackendClient } from '../../backend/client';
import type { RingRef } from '../../backend/protocol.gen';

const CallEmbedContext = createContext<CallEmbed | undefined>(undefined);

export const CallEmbedContextProvider = CallEmbedContext.Provider;

export const useCallEmbed = (): CallEmbed | undefined => {
  const callEmbed = useContext(CallEmbedContext);

  return callEmbed;
};

const CallEmbedRefContext = createContext<RefObject<HTMLDivElement | null> | undefined>(undefined);
export const CallEmbedRefContextProvider = CallEmbedRefContext.Provider;
export const useCallEmbedRef = (): RefObject<HTMLDivElement | null> => {
  const ref = useContext(CallEmbedRefContext);
  if (!ref) {
    throw new Error('CallEmbedRef is not provided!');
  }
  return ref;
};

export type CallStartParams = {
  room: { roomId: string };
  dm: boolean;
  /** Whether the room has a call going on already: the call joins it then. */
  ongoing: boolean;
  pref?: CallPreferences;
  /**
   * The ring the call answers, if it answers one: every attempt names it, so
   * the backend refuses one once that call is over instead of joining
   * whatever call the room has then.
   */
  answering?: RingRef;
};

const CallRetryContext = createContext<CallRetry<CallStartParams> | undefined>(undefined);
export const CallRetryContextProvider = CallRetryContext.Provider;
export const useCallRetry = (): CallRetry<CallStartParams> => {
  const callRetry = useContext(CallRetryContext);
  if (!callRetry) {
    throw new Error('CallRetry is not provided!');
  }
  return callRetry;
};

/** Retry state of the call in `roomId` (or of any call without one). */
export const useCallAttempt = (roomId?: string): CallAttempt | undefined => {
  const attempt = useAtomValue(callAttemptAtom);
  return roomId === undefined || attempt?.roomId === roomId ? attempt : undefined;
};

export const createCallEmbed = (
  client: BackendClient,
  identity: CallIdentity,
  { room, dm, ongoing, pref, answering }: CallStartParams,
  themeKind: ElementCallThemeKind,
  container: HTMLElement
): CallEmbed => {
  // Hard stop, not just hidden UI: with calls disabled the Element Call widget
  // must never load, since its WebRTC traffic can reveal the real IP no matter
  // what proxy is configured. Fail-closed: this also fires while the desktop
  // settings are still loading, but the call UI gates on the same check, so
  // reaching it then means something bypassed the UI.
  if (areCallsDisabled()) {
    throw new Error('Calls are disabled in Desktop settings.');
  }

  const controlState = pref && new CallControlState(pref.microphone, pref.video, pref.sound);
  // Without preferences the embed starts with the camera off (CallEmbed's default state).
  const intent = CallEmbed.getIntent(dm, ongoing, controlState?.video ?? false);

  return new CallEmbed({
    client,
    identity,
    roomId: room.roomId,
    intent,
    theme: themeKind,
    container,
    initialControlState: controlState,
    answering,
  });
};

/**
 * The parameters of a new embed for the call `embed` runs: the call going on, with the
 * user's media choices by now.
 */
export const reconnectParams =
  (embed: CallEmbed | undefined) =>
  (params: CallStartParams): CallStartParams => ({
    ...params,
    ongoing: true,
    pref: embed ? embed.mediaChoices() : params.pref,
  });

/** Starts a call in a room, or joins the one going on there. */
export const useCallStart = (dm = false) => {
  const callRetry = useCallRetry();

  const startCall = useCallback(
    (roomId: string, ongoing: boolean, pref?: CallPreferences, answering?: RingRef) => {
      // The embed itself is created (and re-created on retries) by CallEmbedProvider.
      callRetry.start({ room: { roomId }, dm, ongoing, pref, answering });
    },
    [callRetry, dm]
  );

  return startCall;
};

export const useCallJoined = (embed?: CallEmbed): boolean => {
  const [joined, setJoined] = useState(embed?.joined ?? false);

  useClientWidgetApiEvent(
    embed?.call,
    ElementWidgetActions.JoinCall,
    useCallback(() => {
      setJoined(true);
    }, [])
  );
  // The embed stays alive until EC asks to be closed, but the user has left the call.
  useClientWidgetApiEvent(
    embed?.call,
    ElementWidgetActions.HangupCall,
    useCallback(() => {
      setJoined(false);
    }, [])
  );

  useEffect(() => {
    if (!embed) {
      setJoined(false);
    }
  }, [embed]);

  return joined;
};

const useCallEmbedState = <T>(embed: CallEmbed | undefined, read: (e: CallEmbed) => T, empty: T) =>
  useSyncExternalStore(
    useCallback(
      (onChange: () => void) => embed?.onStateChange(onChange) ?? (() => undefined),
      [embed]
    ),
    () => (embed ? read(embed) : empty)
  );

/** Whether the user has left the call and EC is still leaving it before being torn down. */
export const useCallLeaving = (embed?: CallEmbed): boolean =>
  useCallEmbedState(embed, (e) => e.leaving, false);

/** Whether EC connected (sent its MatrixRTC membership). */
export const useCallConnected = (embed?: CallEmbed): boolean =>
  useCallEmbedState(embed, (e) => e.connected, false);

/** Why EC failed (it is then showing its own error page), if it did. */
export const useCallError = (embed?: CallEmbed): CallErrorReason | undefined =>
  useCallEmbedState(embed, (e) => e.error, undefined);

/** What to tell the user when EC failed or is being retried, or undefined otherwise. */
export const useCallErrorMessage = (embed?: CallEmbed): string | undefined => {
  const error = useCallError(embed);
  const attemptMessage = getCallAttemptMessage(useCallAttempt(embed?.roomId ?? ''));
  if (attemptMessage) return attemptMessage;
  if (error === 'timeout') return "Call couldn't connect";
  if (error === 'failed') return embed?.errorTitle ?? 'Call failed';
  return undefined;
};

export const useCallTeardown = (embed: CallEmbed, callback: () => void) => {
  useEffect(() => embed.onTeardown(callback), [embed, callback]);
};

export const useCallThemeSync = (embed: CallEmbed) => {
  const theme = useTheme();

  useEffect(() => {
    const name: ElementCallThemeKind = theme.kind === ThemeKind.Dark ? 'dark' : 'light';

    embed.setTheme(name);
  }, [theme.kind, embed]);
};

export const useCallEmbedPlacementSync = (
  containerViewRef: RefObject<HTMLDivElement | null>
): void => {
  const callEmbedRef = useCallEmbedRef();

  const syncCallEmbedPlacement = useCallback(() => {
    const embedEl = callEmbedRef.current;
    const container = containerViewRef.current;
    if (!embedEl || !container) return;

    embedEl.style.top = `${container.offsetTop}px`;
    embedEl.style.left = `${container.offsetLeft}px`;
    embedEl.style.width = `${container.clientWidth}px`;
    embedEl.style.height = `${container.clientHeight}px`;
  }, [callEmbedRef, containerViewRef]);

  useResizeObserver(
    syncCallEmbedPlacement,
    useCallback(() => containerViewRef.current, [containerViewRef])
  );
};
