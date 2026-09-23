import React, { ReactNode, useCallback, useEffect, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  CallEmbedContextProvider,
  CallEmbedRefContextProvider,
  useCallTeardown,
  useCallError,
  useCallJoined,
  useCallThemeSync,
  useCallMemberSoundSync,
} from '../hooks/useCallEmbed';
import { callChatAtom, callEmbedAtom } from '../state/callEmbed';
import { CallEmbed } from '../plugins/call';
import { useSelectedRoom } from '../hooks/router/useSelectedRoom';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import { useDesktopSettings } from '../hooks/useDesktopSettings';

const CALL_STARTUP_TIMEOUT_MS = 15_000;
const noop = () => undefined;

function CallUtils({ embed }: { embed: CallEmbed }) {
  const setCallEmbed = useSetAtom(callEmbedAtom);

  useCallMemberSoundSync(embed);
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
    let removeCapabilitiesListener: () => void = noop;
    let removePreparingErrorListener: () => void = noop;
    let settled = false;
    const clearStartup = () => {
      if (settled) return;
      settled = true;
      if (startupTimer !== null) {
        window.clearTimeout(startupTimer);
      }
      removeReadyListener();
      removeCapabilitiesListener();
      removePreparingErrorListener();
    };

    const failStartup = () => {
      if (settled) return;
      clearStartup();
      setCallEmbed(undefined);
    };

    removeReadyListener = callEmbed.onReady(() => {
      clearStartup();
    });
    removeCapabilitiesListener = callEmbed.onCapabilitiesNotified(() => {
      clearStartup();
    });
    removePreparingErrorListener = callEmbed.onPreparingError(() => {
      failStartup();
    });
    startupTimer = window.setTimeout(() => {
      failStartup();
    }, CALL_STARTUP_TIMEOUT_MS);

    return () => {
      clearStartup();
    };
  }, [callEmbed, setCallEmbed]);

  // A failed EC shows its own error page (details, Reconnect, Close), which must be seen.
  const callVisible =
    callEmbed && selectedRoom === callEmbed.roomId && (joined || callError) && !chatOnlyView;

  return (
    <CallEmbedContextProvider value={callEmbed}>
      {callEmbed && <CallUtils embed={callEmbed} />}
      <CallEmbedRefContextProvider value={callEmbedRef}>{children}</CallEmbedRefContextProvider>
      <div
        data-call-embed-container
        style={{
          visibility: callVisible ? undefined : 'hidden',
          position: 'fixed',
          top: 0,
          left: 0,
          width: '100%',
          height: '50%',
        }}
        ref={callEmbedRef}
      />
    </CallEmbedContextProvider>
  );
}
