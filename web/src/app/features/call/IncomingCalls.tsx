import { notifier } from '../../host/ways';
import React, { useEffect, useRef, useState } from 'react';
import { Avatar, Box, Button, Icon, Icons, Text, color } from 'folds';
import { useAtomValue } from 'jotai';
import { useAccount, useCommand, useStreamValue } from '../../../backend/hooks';
import { IncomingCall as Ring } from '../../../backend/protocol.gen';
import { useCallAttempt, useCallEmbed, useCallError, useCallStart } from '../../hooks/useCallEmbed';
import { useCallPreferences } from '../../state/hooks/callPreferences';
import { useRoomSummary } from '../../hooks/useRooms';
import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';
import { StateEvent } from '../../../types/matrix/room';
import { memberName, memberNameWithId, useMember } from '../../hooks/useMembers';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { mDirectAtom } from '../../state/mDirectList';
import { UserAvatar } from '../../components/user-avatar';
import { IdBeside } from '../../components/user-id';
import { useNotifiesHere } from '../../state/hooks/notifiesHere';
import { notificationPermission } from '../../utils/dom';
import {
  areCallsDisabled,
  hideShellCallNotification,
  showShellCallNotification,
  webrtcMissing,
} from '../../utils/desktop';
import { useDesktopSettings } from '../../hooks/useDesktopSettings';
import { ringToneSwitch, startRingtone } from './ringtone';
import { claimRing, ringRef, ringRevision, ringTag, ringing, watchRingEnds } from './rings';
import { answerBlocked } from './answer';
import * as css from './IncomingCalls.css';
import { nameInWords } from '../../utils/nameInWords';

const ringFailed = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('the notification of a call failed:', error);
};

/**
 * Rings on this tab: the tone (while notification sounds are on) and a
 * system notification, in the one tab that claims the ring, once for its
 * whole life (`claimRing`). Every tab shows the ring itself. All of it is of one revision of the ring (its card is
 * keyed by it) and ends at the ring's end at the latest.
 */
function useRinging(account: string, ring: Ring, title: string) {
  const { show: showNotifications, sound: sounds } = useNotifiesHere(account);
  const latest = { showNotifications, title, ring };
  const settings = useRef(latest);
  settings.current = latest;
  const [claimed, setClaimed] = useState(false);

  // The tone follows the setting while it plays: off at once when sounds are
  // turned off, on again when they are turned back on during the ring.
  const [tone] = useState(() => ringToneSwitch(startRingtone, ring.expiresTs));
  useEffect(() => {
    tone.set(claimed && sounds);
  }, [tone, claimed, sounds]);
  useEffect(() => () => tone.set(false), [tone]);

  const revision = ringRevision(ring);
  const tag = ringTag(ring);
  const ends = ring.expiresTs;
  useEffect(() => {
    let notification: Notification | undefined;
    let hide: (() => void) | undefined;
    let over = false;
    claimRing(revision, ends).then((mine) => {
      // The ring may have ended while the claim was asked for.
      if (!mine || over || Date.now() >= ends) return;
      setClaimed(true);
      if (!settings.current.showNotifications || document.hasFocus()) return;
      if (notifier() === 'app') {
        const named = ringRef(settings.current.ring);
        const showing = showShellCallNotification(account, named, settings.current.title).catch(
          ringFailed
        );
        // Never before it was shown.
        hide = () => {
          showing.then(() => hideShellCallNotification(account, named)).catch(ringFailed);
        };
        return;
      }
      if (notificationPermission('granted')) {
        notification = new window.Notification(settings.current.title, {
          body: 'Incoming call',
          tag,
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
      hide?.();
    };
  }, [account, revision, tag, ends]);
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
  const caller = memberNameWithId(member, sender);
  const title = direct || !room ? caller : `${nameInWords(caller)} in ${nameInWords(room.name)}`;
  useRinging(useAccount(), ring, title);

  // The answer names the ring: the backend refuses it once that call is
  // over, rather than joining whatever call the room has then.
  const join = (video: boolean) => {
    startCall(roomId, true, { microphone, video, sound: true }, ringRef(ring));
    navigateRoom(roomId);
  };
  // The ring stays until the decline reached the homeserver: until then the
  // caller and the account's other devices go on ringing.
  const [declining, setDeclining] = useState(false);
  const [declineError, setDeclineError] = useState<string>();
  const decline = () => {
    setDeclining(true);
    setDeclineError(undefined);
    command('call.decline', ringRef(ring)).catch((error: unknown) => {
      setDeclining(false);
      setDeclineError(error instanceof Error ? error.message : String(error));
    });
  };

  const { blocked, reason } = answerBlocked({
    callsDisabled,
    webrtcMissing: webrtcMissing(),
    permissionsKnown: details !== undefined,
    canCall,
    inOtherCall,
  });

  return (
    <div className={css.IncomingCall} role="alertdialog" aria-label={`Call from ${caller}`}>
      <Box gap="300" alignItems="Center">
        <Avatar size="300">
          <UserAvatar
            userId={sender}
            src={mediaUrl(member?.avatarUrl, 96)}
            alt={name}
            renderFallback={() => <Icon size="200" src={Icons.User} filled />}
          />
        </Avatar>
        <Box grow="Yes" direction="Column" style={{ minWidth: 0 }}>
          <Text size="H5" truncate>
            {name}
          </Text>
          {member?.nameAmbiguous && <IdBeside userId={sender} />}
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
          disabled={blocked}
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
          disabled={blocked}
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
  // A ring ends at its end by the page's own clock, with no new snapshot,
  // and is looked at again when the page comes back from the background.
  const [looked, setLooked] = useState(0);
  // A ring for the call being joined here stops at once, before the
  // homeserver tells the backend. A call that failed and only waits to be
  // closed joins nothing: whoever rings there then is heard.
  const callError = useCallError(callEmbed);
  const phase = useCallAttempt(callEmbed?.roomId)?.phase;
  const tried = phase === 'connecting' || phase === 'retrying';
  const joining = callError && !tried ? undefined : callEmbed?.roomId;
  const shown = ringing(rings, Date.now()).filter((ring) => ring.roomId !== joining);
  // Each end of a drawn card is waited for in turn: the next once the one
  // before came.
  const drawn = shown.map((ring) => `${ringRevision(ring)}:${ring.expiresTs}`).join('\n');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => watchRingEnds(shown, () => setLooked((n) => n + 1)), [drawn, looked]);
  useEffect(() => {
    const look = () => setLooked((n) => n + 1);
    window.addEventListener('focus', look);
    document.addEventListener('visibilitychange', look);
    return () => {
      window.removeEventListener('focus', look);
      document.removeEventListener('visibilitychange', look);
    };
  }, []);
  if (shown.length === 0) return null;
  return (
    <div className={css.IncomingCalls} data-testid="incoming-calls">
      {shown.map((ring) => (
        <IncomingCallCard key={ringRevision(ring)} ring={ring} />
      ))}
    </div>
  );
}
