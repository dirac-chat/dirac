import {
  createContext,
  RefObject,
  useCallback,
  useContext,
  useEffect,
  useSyncExternalStore,
} from 'react';
import { useAtomValue } from 'jotai';
import { CallEmbed, CallIdentity, ElementCallThemeKind } from '../plugins/call';
import { ThemeKind, useTheme } from './useTheme';
import { callAttemptAtom } from '../state/callEmbed';
import { useResizeObserver } from './useResizeObserver';
import { CallControlState } from '../plugins/call/CallControlState';
import type { CallErrorReason } from '../plugins/call/CallTeardown';
import { CallAttempt, CallRetry, getCallAttemptMessage } from '../plugins/call/CallRetry';
import { CallPreferences } from '../state/callPreferences';
import type { RefusedDevices } from '../plugins/call/CallControl';
import type { CapturedDevice } from '../plugins/call/frameDevices';
import { askAgain, reconnectParams, startParams, startsVideo } from '../plugins/call/startParams';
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
  /** The devices whose refusal the user dismissed in an earlier frame of this call. */
  dismissed?: CapturedDevice[];
  /**
   * What the attempt before was refused, when this one follows it by itself: off in `pref`,
   * and not asked for until the user switches it on.
   */
  refused?: RefusedDevices;
  /**
   * The ring the call answers, if it answers one: every attempt names it, so
   * the backend refuses one once that call is over instead of joining
   * whatever call the room has then.
   */
  answering?: RingRef;
  /**
   * The press of Answer this call comes from: its retries and reconnects
   * carry it, and the backend lets only those start the call again after
   * the ring stopped.
   */
  launch?: string;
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
  params: CallStartParams,
  themeKind: ElementCallThemeKind,
  container: HTMLElement
): CallEmbed => {
  const { room, dm, ongoing, pref, dismissed, refused, answering, launch } = params;
  // Hard stop, not just hidden UI: with calls disabled the Element Call widget
  // must never load, since its WebRTC traffic can reveal the real IP no matter
  // what proxy is configured. Fail-closed: this also fires while the desktop
  // settings are still loading, but the call UI gates on the same check, so
  // reaching it then means something bypassed the UI.
  if (areCallsDisabled()) {
    throw new Error('Calls are turned off in Settings, under Desktop App.');
  }

  const controlState = pref && new CallControlState(pref.microphone, pref.video, pref.sound);
  // Without preferences the embed starts with the camera off (CallEmbed's default state).
  const intent = CallEmbed.getIntent(dm, ongoing, startsVideo(params));

  return new CallEmbed({
    client,
    identity,
    roomId: room.roomId,
    intent,
    theme: themeKind,
    container,
    initialControlState: controlState,
    dismissed,
    refused,
    answering,
    launch,
  });
};

export { askAgain, reconnectParams };

/** Starts a call in a room, or joins the one going on there. */
export const useCallStart = (dm = false) => {
  const callRetry = useCallRetry();

  const startCall = useCallback(
    (roomId: string, ongoing: boolean, pref?: CallPreferences, answering?: RingRef) => {
      // The embed itself is created (and re-created on retries) by CallEmbedProvider.
      callRetry.start(startParams(roomId, dm, ongoing, pref, answering));
    },
    [callRetry, dm]
  );

  return startCall;
};

const useCallEmbedState = <T>(embed: CallEmbed | undefined, read: (e: CallEmbed) => T, empty: T) =>
  useSyncExternalStore(
    useCallback(
      (onChange: () => void) => embed?.onStateChange(onChange) ?? (() => undefined),
      [embed]
    ),
    () => (embed ? read(embed) : empty)
  );

/**
 * Whether the call in this embed is joined, as the embed took the widget's
 * joins: a join it ignored after Hang Up, or passed on as a Reconnect, never
 * counts, and a replacement embed starts unjoined.
 */
export const useCallJoined = (embed?: CallEmbed): boolean =>
  useCallEmbedState(embed, (e) => e.joined, false);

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

    // Where the container is in what the frame is placed in, past what lies
    // between them.
    let top = 0;
    let left = 0;
    let at: Element | null = container;
    while (at instanceof HTMLElement && at !== embedEl.offsetParent) {
      top += at.offsetTop;
      left += at.offsetLeft;
      at = at.offsetParent;
    }
    embedEl.style.top = `${top}px`;
    embedEl.style.left = `${left}px`;
    embedEl.style.width = `${container.clientWidth}px`;
    embedEl.style.height = `${container.clientHeight}px`;
  }, [callEmbedRef, containerViewRef]);

  useResizeObserver(
    syncCallEmbedPlacement,
    useCallback(() => containerViewRef.current, [containerViewRef])
  );
};
