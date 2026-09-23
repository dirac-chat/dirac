import React, { RefObject, useRef } from 'react';
import { Badge, Box, Button, color, Header, Scroll, Text, toRem } from 'folds';
import { useSetAtom } from 'jotai';
import {
  useCallEmbed,
  useCallJoined,
  useCallEmbedPlacementSync,
  useCallErrorMessage,
} from '../../hooks/useCallEmbed';
import { callEmbedAtom } from '../../state/callEmbed';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { PrescreenControls } from './PrescreenControls';
import { usePowerLevelsContext } from '../../hooks/usePowerLevels';
import { useRoom } from '../../hooks/useRoom';
import { useRoomCreators } from '../../hooks/useRoomCreators';
import { useRoomPermissions } from '../../hooks/useRoomPermissions';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { StateEvent } from '../../../types/matrix/room';
import { useCallMembers, useCallSession } from '../../hooks/useCall';
import { CallMemberRenderer } from './CallMemberCard';
import * as css from './styles.css';
import { CallControls } from './CallControls';
import { useLivekitSupport } from '../../hooks/useLivekitSupport';
import { useDesktopSettings } from '../../hooks/useDesktopSettings';
import { areCallsDisabled } from '../../utils/desktop';

// Warning, not a block: joining stays the user's choice, but the proxy setting
// promises to hide their IP and WebRTC media does not go through an HTTP/SOCKS
// proxy — the call servers (and possibly peers) see the real address. Users
// who want a hard guarantee instead have the Disable Calls desktop setting.
function ProxyCallWarning() {
  const proxyUrl = useDesktopSettings()?.activeProxyUrl;
  if (!proxyUrl) return null;

  return (
    <Text style={{ color: color.Warning.Main }} size="T200" align="Center">
      You are using a proxy, but calls use WebRTC, which connects directly and may reveal your IP
      address to call servers and participants.
    </Text>
  );
}

function CallsDisabledMessage() {
  return (
    <Text style={{ color: color.Warning.Main }} size="T200" align="Center">
      Calls are disabled in Desktop settings to prevent WebRTC from revealing your IP address.
    </Text>
  );
}

function LivekitServerMissingMessage() {
  return (
    <Text style={{ margin: 'auto', color: color.Critical.Main }} size="L400" align="Center">
      Your homeserver does not support calling. But you can still join call started by others.
    </Text>
  );
}

function JoinMessage({
  hasParticipant,
  livekitSupported,
}: {
  hasParticipant?: boolean;
  livekitSupported?: boolean;
}) {
  if (hasParticipant) return null;

  if (livekitSupported === false) {
    return <LivekitServerMissingMessage />;
  }

  return (
    <Text style={{ margin: 'auto' }} size="L400" align="Center">
      Voice chat’s empty — Be the first to hop in!
    </Text>
  );
}

function NoPermissionMessage() {
  return (
    <Text style={{ margin: 'auto' }} size="L400" align="Center">
      You don&#39;t have permission to join!
    </Text>
  );
}

function AlreadyInCallMessage() {
  return (
    <Text style={{ margin: 'auto', color: color.Warning.Main }} size="L400" align="Center">
      Already in another call — End the current call to join!
    </Text>
  );
}

function CallPrescreen() {
  const mx = useMatrixClient();
  const room = useRoom();
  const livekitSupported = useLivekitSupport();

  const powerLevels = usePowerLevelsContext();
  const creators = useRoomCreators(room);

  const permissions = useRoomPermissions(creators, powerLevels);
  const hasPermission = permissions.event(StateEvent.GroupCallMemberPrefix, mx.getSafeUserId());

  const callSession = useCallSession(room);
  const callMembers = useCallMembers(room, callSession);
  const hasParticipant = callMembers.length > 0;

  const callEmbed = useCallEmbed();
  const inOtherCall = callEmbed && callEmbed.roomId !== room.roomId;

  const desktopSettings = useDesktopSettings();
  // Fail closed while the settings are still loading (areCallsDisabled treats
  // "unknown" as disabled in the desktop shell) so the Join button is never
  // briefly enabled on a calls-disabled build.
  const callsDisabled = desktopSettings ? desktopSettings.callsDisabled : areCallsDisabled();

  const canJoin = !callsDisabled && hasPermission && (livekitSupported || hasParticipant);

  return (
    <Scroll variant="Surface" hideTrack>
      <Box className={css.CallViewContent} alignItems="Center" justifyContent="Center">
        <Box style={{ maxWidth: toRem(382), width: '100%' }} direction="Column" gap="100">
          {hasParticipant && (
            <Header size="300">
              <Box grow="Yes" alignItems="Center">
                <Text size="L400">Participant</Text>
              </Box>
              <Badge variant="Critical" fill="Solid" size="400">
                <Text as="span" size="L400" truncate>
                  {callMembers.length} Live
                </Text>
              </Badge>
            </Header>
          )}
          <CallMemberRenderer members={callMembers} />
          <PrescreenControls canJoin={canJoin} />
          {desktopSettings?.callsDisabled ? <CallsDisabledMessage /> : <ProxyCallWarning />}
          <Box className={css.PrescreenMessage} alignItems="Center">
            {!inOtherCall &&
              (hasPermission ? (
                <JoinMessage hasParticipant={hasParticipant} livekitSupported={livekitSupported} />
              ) : (
                <NoPermissionMessage />
              ))}
            {inOtherCall && <AlreadyInCallMessage />}
          </Box>
        </Box>
      </Box>
    </Scroll>
  );
}

// EC shows the details (and Close / Reconnect) itself; this is a way out that works even
// when EC is stuck, or the call status bar is hidden (mobile).
function CallErrorBar({ message }: { message: string }) {
  const setCallEmbed = useSetAtom(callEmbedAtom);

  return (
    <Box className={css.CallControlContainer} justifyContent="Center" alignItems="Center" gap="300">
      <Text style={{ color: color.Critical.Main }} size="L400" truncate>
        {message}
      </Text>
      <Button
        variant="Critical"
        fill="Soft"
        size="300"
        radii="Pill"
        onClick={() => setCallEmbed(undefined)}
      >
        <Text size="B300">Close</Text>
      </Button>
    </Box>
  );
}

type CallJoinedProps = {
  containerRef: RefObject<HTMLDivElement>;
  joined: boolean;
  errorMessage?: string;
};
function CallJoined({ joined, containerRef, errorMessage }: CallJoinedProps) {
  const callEmbed = useCallEmbed();

  return (
    <Box grow="Yes" direction="Column">
      <Box grow="Yes" ref={containerRef} />
      {errorMessage && <CallErrorBar message={errorMessage} />}
      {callEmbed && joined && !errorMessage && <CallControls callEmbed={callEmbed} />}
    </Box>
  );
}

export function CallView() {
  const room = useRoom();
  const callContainerRef = useRef<HTMLDivElement>(null);
  useCallEmbedPlacementSync(callContainerRef);

  const callEmbed = useCallEmbed();
  const callJoined = useCallJoined(callEmbed);
  const callErrorMessage = useCallErrorMessage(callEmbed);

  const currentCall = callEmbed?.roomId === room.roomId;
  const currentJoined = currentCall && callJoined;
  // A failed call shows EC's error page where the call would be.
  const currentError = currentCall ? callErrorMessage : undefined;

  return (
    <Box
      className={ContainerColor({ variant: 'Surface' })}
      style={{ minWidth: toRem(280) }}
      grow="Yes"
    >
      {!currentJoined && !currentError && <CallPrescreen />}
      <CallJoined
        joined={currentJoined}
        errorMessage={currentError}
        containerRef={callContainerRef}
      />
    </Box>
  );
}
