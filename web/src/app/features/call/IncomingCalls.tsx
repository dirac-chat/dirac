import React, { useEffect, useRef, useState } from 'react';
import { Avatar, Box, Button, Icon, Icons, Text, color } from 'folds';
import { useAtomValue } from 'jotai';
import { useAccount, useCommand, useStreamValue } from '../../../backend/hooks';
import { IncomingCall as Ring } from '../../../backend/protocol.gen';
import { useCallEmbed, useCallStart } from '../../hooks/useCallEmbed';
import { useCallPreferences } from '../../state/hooks/callPreferences';
import { useRoomSummary } from '../../hooks/useRooms';
import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';
import { StateEvent } from '../../../types/matrix/room';
import { memberName, useMember } from '../../hooks/useMembers';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { mDirectAtom } from '../../state/mDirectList';
import { UserAvatar } from '../../components/user-avatar';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { claimNotification } from '../../notifications/backend';
import { notificationPermission } from '../../utils/dom';
import { areCallsDisabled, webrtcMissing } from '../../utils/desktop';
import { useDesktopSettings } from '../../hooks/useDesktopSettings';
import { ringToneSwitch } from './ringtone';
import * as css from './IncomingCalls.css';

/**
 * Rings on this tab: the tone (while notification sounds are on) and a
 * system notification, in the one tab that claims the ring. Every tab shows
 * the ring itself.
 */
function useRinging(ring: Ring, title: string) {
  const [showNotifications] = useSetting(settingsAtom, 'showNotifications');
  const [sounds] = useSetting(settingsAtom, 'isNotificationSounds');
  const settings = useRef({ showNotifications, title });
  settings.current = { showNotifications, title };
  const [claimed, setClaimed] = useState(false);

  // The tone follows the setting while it plays: off at once when sounds are
  // turned off, on again when they are turned back on during the ring.
  const [tone] = useState(() => ringToneSwitch());
  useEffect(() => {
    tone.set(claimed && sounds);
  }, [tone, claimed, sounds]);
  useEffect(() => () => tone.set(false), [tone]);

  useEffect(() => {
    let notification: Notification | undefined;
    let over = false;
    claimNotification(`ring:${ring.eventId}`).then((mine) => {
      if (!mine || over) return;
      setClaimed(true);
      if (
        settings.current.showNotifications &&
        notificationPermission('granted') &&
        !document.hasFocus()
      ) {
        notification = new window.Notification(settings.current.title, {
          body: 'Incoming call',
          tag: `ring:${ring.eventId}`,
          silent: true,
        });
        notification.onclick = () => {
          window.focus();
          notification?.close();
        };
      }
    });
    return () => {
      over = true;
      notification?.close();
    };
  }, [ring.eventId]);
}

function IncomingCallCard({ ring }: { ring: Ring }) {
  const { roomId, sender } = ring;
  const room = useRoomSummary(roomId);
  const direct = useAtomValue(mDirectAtom).has(roomId);
  const member = useMember(roomId, sender);
  const mediaUrl = useMediaUrl();
  const command = useCommand();
  const callEmbed = useCallEmbed();
  const startCall = useCallStart(direct);
  const { microphone } = useCallPreferences();
  const { navigateRoom } = useRoomNavigate();
  const desktopSettings = useDesktopSettings();
  const callsDisabled = desktopSettings ? desktopSettings.callsDisabled : areCallsDisabled();

  // Answering writes the account's call membership, a state event.
  const details = useRoomDetails(roomId);
  const canCall = useOwnPermissions(details).stateEvent(StateEvent.GroupCallMemberPrefix);

  const name = memberName(member, sender);
  const inOtherCall = callEmbed !== undefined && callEmbed.roomId !== roomId;
  const title = direct || !room ? name : `${name} in ${room.name}`;
  useRinging(ring, title);

  const join = (video: boolean) => {
    startCall(roomId, true, { microphone, video, sound: true });
    navigateRoom(roomId);
  };
  // The ring stays until the decline reached the homeserver: until then the
  // caller and the account's other devices go on ringing.
  const [declining, setDeclining] = useState(false);
  const [declineError, setDeclineError] = useState<string>();
  const decline = () => {
    setDeclining(true);
    setDeclineError(undefined);
    command('call.decline', { roomId, eventId: ring.eventId }).catch((error: unknown) => {
      setDeclining(false);
      setDeclineError(error instanceof Error ? error.message : String(error));
    });
  };

  let reason: string | undefined;
  if (callsDisabled) reason = 'Calls are disabled in Desktop settings.';
  else if (webrtcMissing()) reason = "This system's web engine cannot make calls.";
  else if (details && !canCall) reason = "You don't have permission to join calls here.";
  else if (inOtherCall) reason = 'End the current call to answer.';

  return (
    <div className={css.IncomingCall} role="alertdialog" aria-label={`Call from ${name}`}>
      <Box gap="300" alignItems="Center">
        <Avatar size="300">
          <UserAvatar
            userId={sender}
            src={mediaUrl(member?.avatarUrl, 96)}
            alt={name}
            renderFallback={() => <Icon size="200" src={Icons.User} filled />}
          />
        </Avatar>
        <Box grow="Yes" direction="Column">
          <Text size="H5" truncate>
            {name}
          </Text>
          <Text size="T200" priority="300" truncate>
            {ring.intent === 'video' ? 'Video call' : 'Call'}
            {!direct && room ? ` in ${room.name}` : ''}
          </Text>
        </Box>
      </Box>
      {reason && (
        <Text size="T200" priority="300">
          {reason}
        </Text>
      )}
      {declineError && (
        <Text size="T200" style={{ color: color.Critical.Main }} role="alert">
          Could not decline: {declineError}
        </Text>
      )}
      <Box gap="200" justifyContent="End">
        <Button
          variant="Critical"
          fill="Soft"
          size="300"
          radii="Pill"
          onClick={decline}
          disabled={declining}
          before={<Icon size="100" src={Icons.PhoneDown} filled />}
        >
          <Text size="B300">{declining ? 'Declining…' : 'Decline'}</Text>
        </Button>
        <Button
          variant="Success"
          fill="Soft"
          size="300"
          radii="Pill"
          disabled={reason !== undefined}
          onClick={() => join(false)}
          before={<Icon size="100" src={Icons.Phone} filled />}
        >
          <Text size="B300">Voice</Text>
        </Button>
        <Button
          variant="Success"
          fill="Solid"
          size="300"
          radii="Pill"
          disabled={reason !== undefined}
          onClick={() => join(true)}
          before={<Icon size="100" src={Icons.VideoCamera} filled />}
        >
          <Text size="B300">Video</Text>
        </Button>
      </Box>
    </div>
  );
}

/** The calls that ring the account now, each with a way to answer or decline it. */
export function IncomingCalls() {
  const account = useAccount();
  const rings = useStreamValue('incomingCalls', {}, account) ?? [];
  const callEmbed = useCallEmbed();
  // A ring for the call being joined here stops at once, before the
  // homeserver tells the backend.
  const shown = rings.filter((ring) => ring.roomId !== callEmbed?.roomId);
  if (shown.length === 0) return null;
  return (
    <div className={css.IncomingCalls} data-testid="incoming-calls">
      {shown.map((ring) => (
        <IncomingCallCard key={ring.eventId} ring={ring} />
      ))}
    </div>
  );
}
