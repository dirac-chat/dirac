import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Avatar, Box, Button, Icon, Icons, Text, color } from 'folds';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { notifier } from '../../host/ways';
import { useAccount, useCommand, useSignIn, useStreamValue } from '../../../backend/hooks';
import type { AccountSummary, IncomingCall as Ring } from '../../../backend/protocol.gen';
import { useCallAttempt, useCallError, useCallStart } from '../../hooks/useCallEmbed';
import { ACT, MeantPresses } from '../../hooks/useMeantPress';
import { useCallPreferences } from '../../state/hooks/callPreferences';
import { useRoomSummary } from '../../hooks/useRooms';
import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';
import { StateEvent } from '../../../types/matrix/room';
import { memberName } from '../../hooks/useMembers';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { usePushNotice } from '../../hooks/useNotice';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useSwitchAccount } from '../../hooks/useSwitchAccount';
import { type Answer, answeringAtom, dropAnswerAtom, takeAnswerAtom } from '../../state/answering';
import { showableAccount } from '../../state/backend';
import { callEmbedAtom } from '../../state/callEmbed';
import { noticePlace } from '../../state/notices';
import { notifiedPlace } from '../../state/notificationTap';
import { OtherAccount, nameOf } from '../../pages/client/sidebar/AccountRail';
import { AccountFace } from '../preferences/faces';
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
import type { CallEmbed } from '../../plugins/call';
import { ringToneSwitch, startRingtone } from './ringtone';
import { claimRing, ringRef, ringRevision, ringTag, ringing, watchRingEnds } from './rings';
import { answerBlocked } from './answer';
import * as css from './IncomingCalls.css';
import { nameInWords } from '../../utils/nameInWords';

const onVisibility = (listener: () => void) => {
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
};

/** How long, once its account is open, an answer waits for the account's client. */
const ANSWER_TAKEN_MS = 10_000;

const ringFailed = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('the notification of a call failed:', error);
};

/**
 * Rings on this tab: the tone (while notification sounds are on) and a
 * system notification, in the one tab that claims the ring, once for its
 * whole life (`claimRing`). Every tab shows the ring itself. All of it is
 * of one revision of the ring (its card is keyed by it) and ends at the
 * ring's end at the latest.
 */
function useRinging(account: string, ring: Ring, title: string, open: () => void) {
  const { show: showNotifications, sound: sounds } = useNotifiesHere(account);
  const latest = { showNotifications, title, ring, open };
  const settings = useRef(latest);
  settings.current = latest;
  const [claimed, setClaimed] = useState(false);

  // The tone follows the setting while it plays: off at once when sounds are
  // turned off, on again when they are turned back on during the ring.
  // Away from the screen on Android, its notification rings instead.
  const [tone] = useState(() => ringToneSwitch(startRingtone, ring.expiresTs));
  const away = useSyncExternalStore(onVisibility, () => document.hidden);
  const rings = claimed && sounds && !(away && notifier() === 'android');
  useEffect(() => {
    tone.set(rings);
  }, [tone, rings]);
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
          settings.current.open();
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

/** Whether `embed` runs, or tries to join, the call of that account in that room. */
const isCallOf = (embed: CallEmbed, account: string, roomId: string) =>
  embed.call.account === account && embed.roomId === roomId;

type IncomingCallCardProps = {
  ring: Ring;
  who: AccountSummary;
  /** Whether the account is the one on the screen. */
  own: boolean;
};

/** One ring, within the account it rings for. */
function IncomingCallCard({ ring, who, own }: IncomingCallCardProps) {
  const { roomId, sender } = ring;
  const { account } = who;
  const room = useRoomSummary(roomId);
  const mediaUrl = useMediaUrl();
  const command = useCommand();
  const callEmbed = useAtomValue(callEmbedAtom);
  const [answering, setAnswer] = useAtom(answeringAtom);
  const dropAnswer = useSetAtom(dropAnswerAtom);
  const switchTo = useSwitchAccount();
  const desktopSettings = useDesktopSettings();
  const callsDisabled = desktopSettings ? desktopSettings.callsDisabled : areCallsDisabled();

  // Answering writes the account's call membership, a state event.
  const details = useRoomDetails(roomId);
  const canCall = useOwnPermissions(details).stateEvent(StateEvent.GroupCallMemberPrefix);

  // The ring brings the caller's name and picture along: the card opens no
  // list of members, which would ask the homeserver for it.
  const caller = ring.senderName || memberName(undefined, sender);
  // One that others in the room have too comes with the ID, which the card
  // has on a line of its own.
  const id = ` (${sender})`;
  const shared = caller.endsWith(id);
  const name = shared ? caller.slice(0, -id.length) : caller;
  const inOtherCall = callEmbed !== undefined && !isCallOf(callEmbed, account, roomId);
  const inRoom = room && !room.isDirect ? room.name : undefined;
  const title = inRoom ? `${nameInWords(caller)} in ${nameInWords(inRoom)}` : caller;
  const open = useCallback(() => {
    switchTo(account, notifiedPlace(roomId, undefined), { notified: true }).catch(ringFailed);
  }, [switchTo, account, roomId]);
  useRinging(account, ring, title, open);

  // The answer names the ring: the backend refuses it once that call is
  // over, rather than joining whatever call the room has then. The client of
  // the ring's account joins, once it is on the screen (`AnsweredRing`).
  // Until then no other ring can be answered: one answer at a time.
  const join = (video: boolean) => {
    const answer: Answer = { account, ring: ringRef(ring), video, switches: !own };
    setAnswer(answer);
    // Its client takes it at once; never leave the cards waiting for it.
    const dropLater = () => window.setTimeout(() => dropAnswer(answer), ANSWER_TAKEN_MS);
    if (own) {
      dropLater();
      return;
    }
    switchTo(account, notifiedPlace(roomId, undefined))
      .then((outcome) => {
        if (outcome.status !== 'opened') dropAnswer(answer);
        else dropLater();
      })
      .catch((error: unknown) => {
        dropAnswer(answer);
        ringFailed(error);
      });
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
            src={mediaUrl(ring.senderAvatarUrl, 96)}
            alt={name}
            renderFallback={() => <Icon size="200" src={Icons.User} filled />}
          />
        </Avatar>
        <Box grow="Yes" direction="Column" style={{ minWidth: 0 }}>
          <Text size="H5" truncate>
            {name}
          </Text>
          {shared && <IdBeside userId={sender} />}
          <Text size="T200" priority="300" truncate>
            {ring.intent === 'video' ? 'Video call' : 'Call'}
            {inRoom ? ` in ${inRoom}` : ''}
          </Text>
        </Box>
      </Box>
      {!own && (
        <Box
          as="span"
          gap="200"
          alignItems="Center"
          role="img"
          aria-label={`Call for your account, ${nameOf(who)}.`}
          title={account}
          style={{ minWidth: 0 }}
        >
          <Text as="span" size="T200" priority="300" style={{ flexShrink: 0 }}>
            For your account
          </Text>
          <AccountFace who={who} size={20} round={6} />
          <Text as="span" size="T200" truncate>
            {nameOf(who)}
          </Text>
        </Box>
      )}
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
      {/* The card comes by itself, and moves as others come and go. */}
      <MeantPresses comes offered={ringRevision(ring)}>
        <Box gap="200" justifyContent="End">
          <Button
            variant="Critical"
            fill="Soft"
            size="300"
            radii="Pill"
            onClick={decline}
            disabled={declining}
            before={<Icon size="100" src={Icons.PhoneDown} filled />}
            {...ACT}
          >
            <Text size="B300">{declining ? 'Declining…' : 'Decline'}</Text>
          </Button>
          <Button
            variant="Success"
            fill="Soft"
            size="300"
            radii="Pill"
            disabled={blocked || answering !== undefined}
            onClick={() => join(false)}
            before={<Icon size="100" src={Icons.Phone} filled />}
            {...ACT}
          >
            <Text size="B300">Voice</Text>
          </Button>
          <Button
            variant="Success"
            fill="Solid"
            size="300"
            radii="Pill"
            disabled={blocked || answering !== undefined}
            onClick={() => join(true)}
            before={<Icon size="100" src={Icons.VideoCamera} filled />}
            {...ACT}
          >
            <Text size="B300">Video</Text>
          </Button>
        </Box>
      </MeantPresses>
    </div>
  );
}

/** The cards of the calls that ring the account around it. */
function RingsOf({ who, own }: { who: AccountSummary; own: boolean }) {
  const { account } = who;
  const rings = useStreamValue('incomingCalls', {}, account) ?? [];
  const callEmbed = useAtomValue(callEmbedAtom);
  // A ring ends at its end by the page's own clock, with no new snapshot,
  // and is looked at again when the page comes back from the background.
  const [looked, setLooked] = useState(0);
  // A ring for the call being joined here stops at once, before the
  // homeserver tells the backend. A call that failed and only waits to be
  // closed joins nothing: whoever rings there then is heard.
  const callError = useCallError(callEmbed);
  const phase = useCallAttempt(callEmbed?.roomId)?.phase;
  const tried = phase === 'connecting' || phase === 'retrying';
  const joining = callError && !tried ? undefined : callEmbed;
  const shown = ringing(rings, Date.now()).filter(
    (ring) => !joining || !isCallOf(joining, account, ring.roomId)
  );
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
    <div className={css.Rings} data-testid="incoming-calls">
      {shown.map((ring) => (
        <IncomingCallCard key={ringRevision(ring)} ring={ring} who={who} own={own} />
      ))}
    </div>
  );
}

/**
 * The calls that ring any of the accounts now, over whatever is open, each
 * with a way to answer or decline it: a ring is for the user, not for the
 * account they look at. One of an account that is not on the screen says
 * whose it is. `shown` is the account on the screen; a switch to another
 * leaves the cards, and their tone, as they are.
 */
export function IncomingCalls({
  accounts,
  shown,
}: {
  accounts: readonly AccountSummary[];
  shown?: string;
}) {
  return (
    <div className={css.IncomingCalls}>
      {accounts
        .filter((who) => showableAccount(who) && who.homeserver)
        .map((who) => (
          <OtherAccount key={who.signIn ?? who.slot} summary={who}>
            <RingsOf who={who} own={who.account === shown} />
          </OtherAccount>
        ))}
    </div>
  );
}

/** Joins the call of a ring that was answered, in the client of its account. */
export function AnsweredRing() {
  const account = useAccount();
  const signIn = useSignIn();
  const answer = useAtomValue(answeringAtom);
  const take = useSetAtom(takeAnswerAtom);
  const startCall = useCallStart(true);
  const { microphone } = useCallPreferences();
  const { navigateRoom } = useRoomNavigate();
  const join = ({ ring, video, switches }: Answer) => {
    try {
      startCall(ring.roomId, true, { microphone, video, sound: true }, ring);
    } finally {
      // Also when the call cannot start: the room says so.
      if (!switches) navigateRoom(ring.roomId);
    }
  };
  const pushNotice = usePushNotice();
  const failed = (error: unknown, roomId: string) => {
    ringFailed(error);
    pushNotice('Couldn’t connect to the call', 'error', {
      place: noticePlace(account, signIn, roomId),
    });
  };
  const joinRef = useRef(join);
  joinRef.current = join;
  const failedRef = useRef(failed);
  failedRef.current = failed;
  useEffect(() => {
    const taken = answer && take(account);
    if (!taken) return;
    try {
      joinRef.current(taken);
    } catch (error) {
      failedRef.current(error, taken.ring.roomId);
    }
  }, [answer, take, account]);
  return null;
}
