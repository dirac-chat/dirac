import React, { MouseEventHandler, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { Avatar, Box, Button, Icon, Icons, Line, Spinner, Text, color, toRem } from 'folds';
import { ownerCallMode } from '../../../backend/serverHost';
import type { CallMember } from '../../../backend/protocol.gen';
import { SequenceCard } from '../../components/sequence-card';
import { UserAvatar } from '../../components/user-avatar';
import { useRoomCall } from '../../hooks/useCall';
import { useCallStart } from '../../hooks/useCallEmbed';
import { useLaunchProxy } from '../../hooks/useLaunchProxy';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { memberName, useMember } from '../../hooks/useMembers';
import { callRefusedAtom } from '../../state/callEmbed';
import type { CallPreferences } from '../../state/callPreferences';
import { useCallPreferencesAtom } from '../../state/hooks/callPreferences';
import { useOpenPersonCard } from '../../state/personCard';
import { LiveChipText } from '../call-status/styles.css';
import { CALL_BLOCK_LINE, CallBlock } from './callBlocked';
import { CallChatButton } from './CallControls';
import { RelayUnreachableMessage } from './CallEndedNotice';
import { DeviceButton } from './callButtons';
import { useCallBlocked } from './useCallBlocked';
import * as css from './call.css';

const FIRST_SHOWN = 4;

/** One device in the call, as a card that opens the person's profile. */
function CallMemberCard({ roomId, member }: { roomId: string; member: CallMember }) {
  const { userId, audioOnly } = member;
  const person = useMember(roomId, userId);
  const mediaUrl = useMediaUrl();
  const openPersonCard = useOpenPersonCard();
  const name = memberName(person, userId);
  const openProfile: MouseEventHandler<HTMLButtonElement> = (evt) =>
    openPersonCard(roomId, userId, evt.currentTarget.getBoundingClientRect());

  return (
    <SequenceCard
      as="button"
      type="button"
      className={css.Member}
      variant="SurfaceVariant"
      radii="500"
      data-call-member={userId}
      onClick={openProfile}
    >
      <Avatar size="200" radii="400">
        <UserAvatar
          userId={userId}
          src={mediaUrl(person?.avatarUrl, 48)}
          alt={name}
          renderFallback={() => <Icon size="50" src={Icons.User} filled />}
        />
      </Avatar>
      <Box grow="Yes" style={{ minWidth: 0 }}>
        <Text as="span" size="L400" truncate>
          {name}
        </Text>
      </Box>
      {audioOnly && <Icon size="200" src={Icons.VideoCameraMute} />}
    </SequenceCard>
  );
}

function CallMembers({ roomId, members }: { roomId: string; members: readonly CallMember[] }) {
  const [all, setAll] = useState(false);
  const more = members.length - FIRST_SHOWN;
  const shown = all ? members : members.slice(0, FIRST_SHOWN);
  return (
    <Box direction="Column" gap="100">
      <Box alignItems="Center" justifyContent="SpaceBetween" gap="200">
        <Text size="L400">Participant</Text>
        <Text as="span" size="L400" className={LiveChipText}>
          {members.length} Live
        </Text>
      </Box>
      <Box direction="Column">
        {shown.map((member) => (
          <CallMemberCard
            key={`${member.userId}|${member.deviceId}`}
            roomId={roomId}
            member={member}
          />
        ))}
        {more > 0 && (
          <SequenceCard
            as="button"
            type="button"
            className={css.Member}
            variant="SurfaceVariant"
            radii="500"
            aria-expanded={all}
            onClick={() => setAll(!all)}
          >
            <Icon size="200" src={all ? Icons.ChevronTop : Icons.ChevronBottom} />
            <Text as="span" size="L400">
              {all ? 'Show Less' : `${more} More`}
            </Text>
          </SequenceCard>
        )}
      </Box>
    </Box>
  );
}

const OFF: ReadonlySet<CallBlock | undefined> = new Set(['server', 'settings', 'engine'] as const);

/** What the network learns of a call from here, where that is not what one would expect. */
const useCallWarning = (): string | undefined => {
  const proxy = useLaunchProxy();
  if (proxy.state === 'known' && proxy.proxied) {
    return 'Calls do not use your proxy: call servers can see your IP address.';
  }
  if (ownerCallMode() === 'direct') {
    return 'Calls connect from this device directly: call servers can see its IP address.';
  }
  return undefined;
};

/** Why there is no call, or what one would find in it. */
function BeforeLine({ roomId, block }: { roomId: string; block: CallBlock | undefined }) {
  const empty = useRoomCall(roomId) === undefined;
  const refusal = useAtomValue(callRefusedAtom);
  const warning = useCallWarning();
  const off = OFF.has(block);
  const refused = refusal?.roomId === roomId ? refusal.reason : undefined;
  if (refused === 'relay' && !off) return <RelayUnreachableMessage port={refusal?.port} />;

  let line: string | undefined;
  if (block && !off) line = CALL_BLOCK_LINE[block];
  else if (refused === 'elsewhere') line = CALL_BLOCK_LINE.elsewhere;
  else if (refused === 'ended') line = 'This call has ended.';
  else if (empty && !off) line = 'Voice chat’s empty — Be the first to hop in!';
  const under = off && block ? CALL_BLOCK_LINE[block] : warning;
  return (
    <Box direction="Column" gap="200">
      {line && (
        <Text size="T200" align="Center" priority={block || refused ? undefined : '300'}>
          {line}
        </Text>
      )}
      {under && (
        <Text size="T200" align="Center" style={{ color: color.Warning.Main }}>
          {under}
        </Text>
      )}
    </Box>
  );
}

type BeforeCallProps = {
  roomId: string;
  direct: boolean;
  canCall: boolean;
  /** Its call is on its way here. */
  joining: boolean;
};

/** A voice room one is not in: who is, how one would join, and the way in. */
export function BeforeCall({ roomId, direct, canCall, joining }: BeforeCallProps) {
  const members = useRoomCall(roomId)?.members ?? [];
  const block = useCallBlocked(roomId, canCall);
  const startCall = useCallStart(direct);
  const [preferences, setPreferences] = useAtom(useCallPreferencesAtom());
  const turn = (what: keyof CallPreferences) => () =>
    setPreferences({ ...preferences, [what]: !preferences[what] });
  const { microphone, sound, video } = preferences;

  return (
    <div className={css.Before}>
      <div className={css.BeforeColumn}>
        {members.length > 0 && <CallMembers roomId={roomId} members={members} />}
        <div className={css.Strip}>
          <Box shrink="No" alignItems="Center" gap="300">
            <DeviceButton device="microphone" on={microphone} onClick={turn('microphone')} />
            <DeviceButton device="sound" on={sound} onClick={turn('sound')} />
            <Line
              variant="SurfaceVariant"
              size="300"
              direction="Vertical"
              className={css.StripLine}
            />
            <DeviceButton device="camera" on={video} onClick={turn('video')} />
            <CallChatButton />
          </Box>
          <Button
            type="button"
            variant="Success"
            fill="Solid"
            style={{ minWidth: toRem(88) }}
            disabled={joining || block !== undefined}
            onClick={() => startCall(roomId, members.length > 0, preferences)}
            before={
              joining ? (
                <Spinner size="200" variant="Success" fill="Solid" />
              ) : (
                <Icon size="200" src={Icons.Phone} filled />
              )
            }
          >
            <Text as="span" size="B400">
              Join
            </Text>
          </Button>
        </div>
        <BeforeLine roomId={roomId} block={block} />
      </div>
    </div>
  );
}
