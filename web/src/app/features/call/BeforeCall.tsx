import React, { ReactNode, RefCallback, useState } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import {
  Badge,
  Box,
  Button,
  Header,
  Icon,
  Icons,
  Line,
  Scroll,
  Spinner,
  Text,
  color,
  toRem,
} from 'folds';
import { ownerCallMode } from '../../../backend/serverHost';
import type { CallMember } from '../../../backend/protocol.gen';
import { SequenceCard } from '../../components/sequence-card';
import { IdBeside } from '../../components/user-id';
import { useRoomCall } from '../../hooks/useCall';
import { useCallEmbed, useCallStart, useCallState } from '../../hooks/useCallEmbed';
import { useDesktopSettings } from '../../hooks/useDesktopSettings';
import { memberName, useMember } from '../../hooks/useMembers';
import { callRefusedAtom, callRowAtom } from '../../state/callEmbed';
import { CallPreferences, turned } from '../../state/callPreferences';
import { useCallPreferencesAtom } from '../../state/hooks/callPreferences';
import { addressLine, callBlocked, roomLine } from './callBlocked';
import { CallChatButton } from './CallControls';
import { RelayUnreachableMessage } from './CallEndedNotice';
import { DeviceButton } from './callButtons';
import { PersonAvatar, useOpenProfile } from './person';
import { useCallFacts } from './useCallBlocked';
import * as css from './call.css';

/** A page of its own in the middle of the call's place, no wider than its buttons need. */
function Narrow({
  people,
  children,
  wayIn,
}: {
  people: ReactNode;
  children: ReactNode;
  wayIn?: RefCallback<HTMLElement>;
}) {
  if (wayIn) {
    return (
      <div className={css.Apart}>
        <div className={css.ApartPeople}>{people}</div>
        <div ref={wayIn} className={css.WayIn}>
          {children}
        </div>
      </div>
    );
  }
  return (
    <Scroll hideTrack variant="Surface">
      <Box className={css.Middle} justifyContent="Center" alignItems="Center">
        <Box style={{ maxWidth: toRem(382), width: '100%' }} gap="100" direction="Column">
          {people}
          {children}
        </Box>
      </Box>
    </Scroll>
  );
}

type RowProps = {
  onClick: React.MouseEventHandler<HTMLButtonElement>;
  text: string;
  /** Under the text. */
  under?: ReactNode;
  /** Around the text. */
  before?: ReactNode;
  after?: ReactNode;
  /** Whose row it is, for the suites to find. */
  userId?: string;
};
/** A row over the buttons, of one run with them. */
function Row({ onClick, text, under, before, after, userId }: RowProps) {
  return (
    <SequenceCard
      as="button"
      type="button"
      onClick={onClick}
      data-call-member={userId}
      className={css.Member}
      radii="500"
      variant="SurfaceVariant"
      gap="300"
      alignItems="Center"
    >
      {before}
      <Box grow="Yes" direction="Column" style={{ minWidth: 0 }}>
        <Text truncate size="L400">
          {text}
        </Text>
        {under}
      </Box>
      {after}
    </SequenceCard>
  );
}

/** One device in the call; a press opens the person's profile. */
function MemberRow({ roomId, who }: { roomId: string; who: CallMember }) {
  const { userId } = who;
  const member = useMember(roomId, userId);
  const openProfile = useOpenProfile(roomId, 'Right');
  return (
    <Row
      userId={userId}
      onClick={openProfile(userId)}
      before={<PersonAvatar userId={userId} member={member} />}
      text={memberName(member, userId)}
      under={member?.nameAmbiguous && <IdBeside userId={userId} />}
      after={who.audioOnly && <Icon src={Icons.VideoCameraMute} size="100" />}
    />
  );
}

const FIRST_SHOWN = 4;

/** Who is in the call: the first few, and the others on request. */
function CallMembers({ roomId, members }: { roomId: string; members: readonly CallMember[] }) {
  const [all, setAll] = useState(false);
  if (members.length === 0) return null;
  const others = members.length - FIRST_SHOWN;
  return (
    <>
      <Header size="300">
        <Box grow="Yes">
          <Text size="L400">Participant</Text>
        </Box>
        <Badge fill="Solid" size="400" variant="Critical">
          <Text truncate size="L400" as="span">
            {members.length} Live
          </Text>
        </Badge>
      </Header>
      {members.slice(0, all ? undefined : FIRST_SHOWN).map((who) => (
        <MemberRow key={`${who.userId}|${who.deviceId}`} roomId={roomId} who={who} />
      ))}
      {others > 0 && (
        <Row
          onClick={() => setAll(!all)}
          text={all ? 'Collapse' : `+${others} ${others === 1 ? 'Other' : 'Others'}`}
          after={<Icon src={all ? Icons.ChevronTop : Icons.ChevronBottom} size="100" />}
        />
      )}
    </>
  );
}

type JoinProps = { off: boolean; waiting: boolean; turning: boolean; onClick: () => void };
/** The way in: gray where there is none, and turning while one is on it. */
function JoinButton({ off, waiting, turning, onClick }: JoinProps) {
  return (
    <Button
      type="button"
      onClick={onClick}
      disabled={off || waiting}
      fill={off ? 'Soft' : 'Solid'}
      variant={off ? 'Secondary' : 'Success'}
      before={
        turning ? (
          <Spinner fill="Solid" variant="Success" size="200" />
        ) : (
          <Icon filled src={Icons.Phone} size="200" />
        )
      }
    >
      <Text size="B400">Join</Text>
    </Button>
  );
}

/** Whether there can be a call here, and what became of the last one. */
function RoomLine({ line, port }: { line: ReturnType<typeof roomLine>; port?: number }) {
  if (line === 'relay') return <RelayUnreachableMessage port={port} />;
  if (!line) return null;
  const tone = line.tone && color[line.tone].Main;
  return (
    <Text align="Center" size="L400" style={{ color: tone, margin: 'auto' }}>
      {line.text}
    </Text>
  );
}

type BeforeCallProps = {
  roomId: string;
  direct: boolean;
  canCall: boolean;
  /** Where the way in stays in sight under the people, who scroll by themselves: put on it. */
  wayIn?: RefCallback<HTMLElement>;
};

/** The call of a room one is not in yet: who is, how one would join, and the way in. */
export function BeforeCall({ roomId, direct, canCall, wayIn }: BeforeCallProps) {
  const members = useRoomCall(roomId)?.members ?? [];
  const facts = useCallFacts(roomId, canCall);
  const settings = useDesktopSettings();
  const setRow = useSetAtom(callRowAtom);
  const start = useCallStart(direct);
  const [preferences, setPreferences] = useAtom(useCallPreferencesAtom());
  const { microphone, sound, video } = preferences;
  const turn = (what: keyof CallPreferences) => () => setPreferences(turned(preferences, what));

  // Its call is on its way here, or on its way out, when it cannot be joined again yet.
  const running = useCallEmbed();
  const here = running?.roomId === roomId;
  const leaving = useCallState(running, (embed) => embed.leaving);

  const last = useAtomValue(callRefusedAtom);
  const refused = !running && last?.roomId === roomId ? last : undefined;
  const address = addressLine({
    owner: ownerCallMode(),
    disabled: settings?.callsDisabled === true,
    proxied: !!settings?.activeProxyUrl,
  });

  return (
    <Narrow wayIn={wayIn} people={<CallMembers roomId={roomId} members={members} />}>
      <SequenceCard
        ref={setRow}
        className={css.Strip}
        variant="SurfaceVariant"
        radii="500"
        gap="400"
        justifyContent="SpaceBetween"
        alignItems="Center"
        wrap="Wrap"
      >
        <Box shrink="No" gap="200" alignItems="Center">
          <DeviceButton device="microphone" on={microphone} onClick={turn('microphone')} />
          <DeviceButton device="sound" on={sound} onClick={turn('sound')} />
        </Box>
        <Line className={css.StripLine} direction="Vertical" size="300" variant="SurfaceVariant" />
        <Box shrink="No" gap="200" alignItems="Center">
          <DeviceButton device="camera" on={video} onClick={turn('video')} />
          <CallChatButton />
        </Box>
        <Box direction="Column" grow="Yes">
          <JoinButton
            off={callBlocked(facts) !== undefined}
            waiting={here}
            turning={here && !leaving}
            onClick={() => start(roomId, members.length > 0, preferences)}
          />
        </Box>
      </SequenceCard>
      {address && (
        <Text align="Center" size="T200" style={{ color: color.Warning.Main }}>
          {address}
        </Text>
      )}
      <Box className={css.Reason} alignItems="Center">
        <RoomLine line={roomLine(facts, refused?.reason)} port={refused?.port} />
      </Box>
    </Narrow>
  );
}
