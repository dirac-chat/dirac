import React, { RefObject, useRef } from 'react';
import { Badge, Box, Button, color, Header, Scroll, Spinner, Text, toRem } from 'folds';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  useCallAttempt,
  useCallEmbed,
  useCallJoined,
  useCallEmbedPlacementSync,
  useCallErrorMessage,
  useCallRetry,
  reconnectParams,
} from '../../hooks/useCallEmbed';
import { callEmbedAtom, callRefusedAtom } from '../../state/callEmbed';
import { Announced } from '../../components/Announced';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { PrescreenControls } from './PrescreenControls';
import { useOwnPermissions } from '../../hooks/useRoomDetails';
import { StateEvent } from '../../../types/matrix/room';
import { useRoomCall } from '../../hooks/useCall';
import { RoomDetails } from '../../../backend/protocol.gen';
import { CallMemberRenderer } from './CallMemberCard';
import * as css from './styles.css';
import { CallControls } from './CallControls';
import type { CallEmbed } from '../../plugins/call/CallEmbed';
import { useLivekitSupport } from '../../hooks/useLivekitSupport';
import { useDesktopSettings } from '../../hooks/useDesktopSettings';
import { areCallsDisabled, webrtcMissing } from '../../utils/desktop';
import { ownerCallMode } from '../../../backend/serverHost';
import { RelayUnreachableMessage } from './CallEndedNotice';
import { RefusedDevicesNotice } from './RefusedDevicesNotice';
import { ReplacedWhileCalling } from '../replaced-identity';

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
      Calls are turned off in Settings, under Desktop App, so that they cannot show your IP address.
    </Text>
  );
}

function ServerCallsOffMessage() {
  return (
    <Text style={{ color: color.Warning.Main }} size="T200" align="Center">
      Calls are off on this Dirac server.
    </Text>
  );
}

function ServerDirectCallWarning() {
  return (
    <Text style={{ color: color.Warning.Main }} size="T200" align="Center">
      This call connects from this device directly: the call&#39;s server sees its IP address.
    </Text>
  );
}

/** What the call view says about calls and the device's address. */
function AddressNotice() {
  const desktopSettings = useDesktopSettings();
  const server = ownerCallMode();
  if (server === 'off') return <ServerCallsOffMessage />;
  if (server === 'direct') return <ServerDirectCallWarning />;
  return desktopSettings?.callsDisabled ? <CallsDisabledMessage /> : <ProxyCallWarning />;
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
  if (livekitSupported === undefined) {
    return (
      <Text style={{ margin: 'auto' }} size="L400" align="Center">
        Asking your homeserver whether it supports calling…
      </Text>
    );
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

function NoWebrtcMessage() {
  return (
    <Text style={{ margin: 'auto', color: color.Warning.Main }} size="L400" align="Center">
      This system&#39;s web engine cannot make calls: it was built without WebRTC.
    </Text>
  );
}

function CallEndedMessage() {
  return (
    <Text style={{ margin: 'auto', color: color.Warning.Main }} size="L400" align="Center">
      This call has ended.
    </Text>
  );
}

function InOtherWindowMessage() {
  return (
    <Text style={{ margin: 'auto', color: color.Warning.Main }} size="L400" align="Center">
      You are in a call in another window — End it there to join here!
    </Text>
  );
}

type CallViewProps = {
  details: RoomDetails;
  direct: boolean;
};

function CallPrescreen({ details, direct }: CallViewProps) {
  const { roomId } = details.summary;
  const livekitSupported = useLivekitSupport();

  // Joining writes the account's call membership, a state event.
  const hasPermission = useOwnPermissions(details).stateEvent(StateEvent.GroupCallMemberPrefix);

  const call = useRoomCall(roomId);
  const callMembers = call?.members ?? [];
  const hasParticipant = callMembers.length > 0;

  const callEmbed = useCallEmbed();
  const inOtherCall = callEmbed && callEmbed.roomId !== roomId;
  const refusal = useAtomValue(callRefusedAtom);
  // `ReplacedInCall` asks about that one.
  const told = refusal?.roomId === roomId && refusal.reason !== 'replaced' && !callEmbed;
  const refused = told ? refusal.reason : undefined;
  // This device is in the room's call from another window: a second join
  // here would be refused.
  const inOtherWindow = !callEmbed && call?.mine === true;

  const desktopSettings = useDesktopSettings();
  // Fail closed while the settings are still loading (areCallsDisabled treats
  // "unknown" as disabled in the desktop shell) so the Join button is never
  // briefly enabled on a calls-disabled build.
  const callsDisabled = desktopSettings ? desktopSettings.callsDisabled : areCallsDisabled();

  const noWebrtc = webrtcMissing();
  const canJoin =
    !callsDisabled &&
    !noWebrtc &&
    hasPermission &&
    !inOtherWindow &&
    (livekitSupported || hasParticipant);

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
          <CallMemberRenderer roomId={roomId} members={callMembers} />
          <PrescreenControls
            roomId={roomId}
            direct={direct}
            ongoing={hasParticipant}
            canJoin={canJoin}
          />
          <AddressNotice />
          <Box className={css.PrescreenMessage} alignItems="Center">
            {noWebrtc && <NoWebrtcMessage />}
            {!noWebrtc && (refused === 'elsewhere' || inOtherWindow) && <InOtherWindowMessage />}
            {!noWebrtc && refused === 'ended' && !inOtherWindow && <CallEndedMessage />}
            {!noWebrtc && refused === 'relay' && !inOtherWindow && (
              <RelayUnreachableMessage port={refusal?.port} />
            )}
            {!inOtherCall &&
              !refused &&
              !inOtherWindow &&
              !noWebrtc &&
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
function CallErrorBar({ message, canRetry }: { message: string; canRetry?: boolean }) {
  const setCallEmbed = useSetAtom(callEmbedAtom);
  const callEmbed = useCallEmbed();
  const callRetry = useCallRetry();

  return (
    <Box className={css.CallControlContainer} justifyContent="Center" alignItems="Center" gap="300">
      <Text style={{ color: color.Critical.Main }} size="L400" truncate>
        {message}
      </Text>
      {canRetry && (
        <Button
          variant="Secondary"
          fill="Soft"
          size="300"
          radii="Pill"
          onClick={() => callRetry.retry(reconnectParams(callEmbed))}
        >
          <Text size="B300">Retry</Text>
        </Button>
      )}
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

// Shown instead of EC while a call that failed to connect is retried.
function CallRetrying({ message }: { message: string }) {
  const setCallEmbed = useSetAtom(callEmbedAtom);

  return (
    <Scroll variant="Surface" hideTrack>
      <Box
        className={css.CallViewContent}
        direction="Column"
        alignItems="Center"
        justifyContent="Center"
        gap="300"
      >
        <Spinner variant="Secondary" size="400" />
        <Text size="L400" align="Center">
          {message}
        </Text>
        <Button
          variant="Secondary"
          fill="Soft"
          size="300"
          radii="Pill"
          onClick={() => setCallEmbed(undefined)}
        >
          <Text size="B300">Cancel</Text>
        </Button>
      </Box>
    </Scroll>
  );
}

/**
 * Whether the call's own screen announces what goes wrong: only on a phone.
 * Elsewhere the call bar below the page does (`CallStatusRenderer`).
 */
const useCallAnnouncements = () =>
  useScreenSizeContext() === ScreenSize.Mobile ? 'polite' : 'off';

type CallJoinedProps = {
  containerRef: RefObject<HTMLDivElement | null>;
  joined: boolean;
  errorMessage?: string;
  canRetry?: boolean;
};
function CallJoined({ joined, containerRef, errorMessage, canRetry }: CallJoinedProps) {
  const callEmbed = useCallEmbed();
  const live = useCallAnnouncements();

  return (
    <Box grow="Yes" direction="Column">
      <Box grow="Yes" ref={containerRef} />
      <Announced aria-live={live}>
        {errorMessage && <CallErrorBar message={errorMessage} canRetry={canRetry} />}
      </Announced>
      {callEmbed && joined && !errorMessage && <ReplacedWhileCalling roomId={callEmbed.roomId} />}
      {callEmbed && joined && !errorMessage && <RefusedDevicesNotice control={callEmbed.control} />}
      {callEmbed && joined && !errorMessage && <CallControls callEmbed={callEmbed} />}
    </Box>
  );
}

/** A room's call: the way in to it, or the call itself while the account is in it here. */
export function CallView({ details, direct }: CallViewProps) {
  const { roomId } = details.summary;
  const callContainerRef = useRef<HTMLDivElement>(null);
  useCallEmbedPlacementSync(callContainerRef);

  const callEmbed = useCallEmbed();
  const callJoined = useCallJoined(callEmbed);
  const callErrorMessage = useCallErrorMessage(callEmbed);
  const live = useCallAnnouncements();

  const callAttempt = useCallAttempt(roomId);

  const currentCall = callEmbed?.roomId === roomId;
  // While retrying EC stays hidden (EC reports the join before it has connected).
  const retrying = currentCall && callAttempt?.phase === 'retrying';
  const currentJoined = currentCall && callJoined && !retrying;
  // A failed call shows EC's error page where the call would be.
  const currentError = currentCall && !retrying ? callErrorMessage : undefined;

  return (
    <Box
      className={ContainerColor({ variant: 'Surface' })}
      style={{ minWidth: `min(100%, ${toRem(280)})` }}
      grow="Yes"
    >
      <Announced aria-live={live}>
        {retrying && callErrorMessage && <CallRetrying message={callErrorMessage} />}
      </Announced>
      {!retrying && !currentJoined && !currentError && (
        <CallPrescreen details={details} direct={direct} />
      )}
      <CallJoined
        joined={currentJoined}
        errorMessage={currentError}
        canRetry={callAttempt?.phase === 'failed'}
        containerRef={callContainerRef}
      />
    </Box>
  );
}
