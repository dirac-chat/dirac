import {
  createContext,
  RefObject,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { MatrixClient, Room } from 'matrix-js-sdk';
import { useAtomValue } from 'jotai';
import {
  CallEmbed,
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
import { getCallMembershipsForRoom, useCallMembersChange, useCallSession } from './useCall';
import { CallPreferences } from '../state/callPreferences';
import { areCallsDisabled } from '../utils/desktop';
import { useAutoDiscoveryInfo } from './useAutoDiscoveryInfo';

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
  room: Room;
  dm: boolean;
  pref?: CallPreferences;
  getWellKnown?: () => Record<string, unknown> | undefined;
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
  mx: MatrixClient,
  room: Room,
  dm: boolean,
  themeKind: ElementCallThemeKind,
  container: HTMLElement,
  pref?: CallPreferences,
  getWellKnown?: () => Record<string, unknown> | undefined
): CallEmbed => {
  // Hard stop, not just hidden UI: with calls disabled the Element Call widget
  // must never load, since its WebRTC traffic can reveal the real IP no matter
  // what proxy is configured. Fail-closed: this also fires while the desktop
  // settings are still loading, but the call UI gates on the same check, so
  // reaching it then means something bypassed the UI.
  if (areCallsDisabled()) {
    throw new Error('Calls are disabled in Desktop settings.');
  }

  const rtcSession = mx.matrixRTC.getRoomSession(room);
  const ongoing = getCallMembershipsForRoom(room, rtcSession).length > 0;

  const controlState = pref && new CallControlState(pref.microphone, pref.video, pref.sound);
  // Without preferences the embed starts with the camera off (CallEmbed's default state).
  const intent = CallEmbed.getIntent(dm, ongoing, controlState?.video ?? false);
  const widget = CallEmbed.getWidget(mx, room, intent, themeKind);

  const embed = new CallEmbed(mx, room, widget, container, controlState, getWellKnown);

  return embed;
};

export const useCallStart = (dm = false) => {
  const callRetry = useCallRetry();
  // `.well-known` rtc_foci is the fallback when the homeserver lacks `/rtc/transports`. The
  // widget asks for transports after starting, so hand it the latest auto-discovery result.
  const autoDiscoveryInfo = useAutoDiscoveryInfo();
  const autoDiscoveryInfoRef = useRef(autoDiscoveryInfo);
  autoDiscoveryInfoRef.current = autoDiscoveryInfo;

  const startCall = useCallback(
    (room: Room, pref?: CallPreferences) => {
      // The embed itself is created (and re-created on retries) by CallEmbedProvider.
      callRetry.start({ room, dm, pref, getWellKnown: () => autoDiscoveryInfoRef.current });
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

export const useCallMemberSoundSync = (embed: CallEmbed) => {
  const callSession = useCallSession(embed.room);
  useCallMembersChange(
    callSession,
    useCallback(() => embed.control.applySound(), [embed])
  );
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
