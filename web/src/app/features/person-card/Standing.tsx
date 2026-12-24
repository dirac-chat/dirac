import React, { FormEvent, ReactNode, useState } from 'react';
import { Input, Text } from 'folds';
import type { Member } from '../../../backend/protocol.gen';
import { useAccount, useCommand } from '../../../backend/hooks';
import { HistoryShareNotice } from '../invite-people/HistoryShareNotice';
import { useKeptRead } from '../../hooks/useKeptRead';
import { ACT } from '../../hooks/useMeantPress';
import { useMember } from '../../hooks/useMembers';
import { useSendInvite } from '../../state/hooks/historyShare';
import { useSetting, useTimeZone } from '../../state/preferences';
import { timeDateAndTime } from '../../utils/time';
import { Act } from '../../components/act';
import type { Rights, Standing as RoomStanding } from './rules';
import { useDoing } from './useDoing';
import * as css from './card.css';
import { nameInWords } from '../../utils/nameInWords';
import { WHY } from '../replaced-identity';

function Notice({
  title,
  tone,
  facts,
  act,
  problem,
  children,
}: {
  title: string;
  tone?: 'critical' | 'warning';
  facts?: ReactNode;
  act?: ReactNode;
  problem?: string;
  children?: ReactNode;
}) {
  return (
    <div className={css.Notice} data-tone={tone} {...ACT}>
      <div className={css.NoticeWords}>
        <Text size="T300" className={css.NoticeTitle}>
          {title}
        </Text>
        {facts}
      </div>
      {act}
      {children}
      {problem && (
        <Text size="T200" className={css.QuestionProblem} role="alert">
          {problem}
        </Text>
      )}
    </div>
  );
}

/** Someone the account blocked, with the way back beside it. */
export function BlockedNotice({ onUnblock }: { onUnblock: () => Promise<unknown> }) {
  const { busy, problem, run } = useDoing('blocked');
  return (
    <Notice
      title="You blocked them"
      tone="critical"
      problem={problem}
      act={
        <Act busy={busy} onClick={() => run(onUnblock)}>
          Unblock
        </Act>
      }
    />
  );
}

/** Somebody in the room whose identity is another than the one the user verified. */
export function ReplacedNotice({ busy, onVerify }: { busy: boolean; onVerify: () => void }) {
  return (
    <Notice
      title="The identity you verified has changed"
      tone="warning"
      facts={<Text size="T200">{WHY}</Text>}
      act={
        <Act busy={busy} onClick={onVerify}>
          Verify Again
        </Act>
      }
    />
  );
}

type MemberEvent = {
  sender?: unknown;
  origin_server_ts?: unknown;
  content?: { reason?: unknown };
};

/** By whom a membership was set, when, and why. */
function Facts({ roomId, member }: { roomId: string; member: Member }) {
  const command = useCommand();
  const account = useAccount();
  const [dateFormatString] = useSetting('dateFormat');
  const [hour24Clock] = useSetting('clock24');
  const zone = useTimeZone();
  const { userId, membership, membershipTs, changedBy } = member;
  const { data, current } = useKeptRead({
    view: [account, 'membership', roomId, userId, membership],
    revision: membershipTs,
    read: async () => {
      const [event] = await command('room.getState', {
        roomId,
        type: 'm.room.member',
        stateKey: userId,
      });
      return (event ?? {}) as MemberEvent;
    },
  });
  // Only what was said of this membership: an earlier one had another reason.
  const event = current ? data : undefined;
  const by = changedBy ?? (typeof event?.sender === 'string' ? event.sender : undefined);
  const ts =
    membershipTs ??
    (typeof event?.origin_server_ts === 'number' ? event.origin_server_ts : undefined);
  const reason = event?.content?.reason;
  const name = useMember(roomId, by ?? '')?.displayName ?? by;
  const when =
    ts === undefined ? undefined : timeDateAndTime(ts, dateFormatString, hour24Clock, zone);
  const facts = [name && `By ${nameInWords(name)}`, when].filter(Boolean).join(', ');
  return (
    <>
      {facts && <Text size="T200">{facts}</Text>}
      {typeof reason === 'string' && reason !== '' && (
        <Text size="T200">
          “<bdi>{reason}</bdi>”
        </Text>
      )}
    </>
  );
}

/** Invites the person, with a word to them if one is typed. */
function InviteNotice({
  roomId,
  userId,
  standing,
  title,
  facts,
}: {
  roomId: string;
  userId: string;
  standing: RoomStanding;
  title: string;
  facts?: ReactNode;
}) {
  const command = useCommand();
  const sendInvite = useSendInvite();
  const { busy, problem, run } = useDoing(standing);
  const [reason, setReason] = useState('');
  const invite = () =>
    run(() =>
      sendInvite(roomId, userId, async () => {
        const params = { roomId, userId, reason: reason.trim() || undefined };
        return (await command('room.invite', params)).history;
      })
    );
  return (
    <form
      onSubmit={(evt: FormEvent) => {
        evt.preventDefault();
        invite();
      }}
    >
      <Notice
        title={title}
        facts={facts}
        problem={problem}
        act={
          <Act submit busy={busy}>
            Invite
          </Act>
        }
      >
        <div className={css.NoticeField}>
          <Input
            variant="Background"
            size="300"
            radii="400"
            aria-label="Reason"
            placeholder="Reason (optional)"
            autoComplete="off"
            value={reason}
            readOnly={busy}
            onChange={(evt: React.ChangeEvent<HTMLInputElement>) => setReason(evt.target.value)}
          />
        </div>
      </Notice>
    </form>
  );
}

/** How someone stands to the room who is not in it, and what can be done about it. */
export function Standing({
  roomId,
  roomName,
  userId,
  member,
  standing,
  rights,
  replaced,
}: {
  roomId: string;
  roomName: string;
  userId: string;
  member: Member | undefined;
  standing: RoomStanding;
  rights: Rights;
  /** The card says already that they are to be verified again. */
  replaced: boolean;
}) {
  const command = useCommand();
  const { busy, problem, run } = useDoing(standing);
  const byOthers = standing !== 'away' && standing !== 'asking';
  const facts = member && byOthers && <Facts roomId={roomId} member={member} />;
  // Whether earlier messages went along with an invitation sent from here.
  const share = (
    <div className={css.Shared}>
      <HistoryShareNotice roomId={roomId} userId={userId} verifyBeside={replaced} />
    </div>
  );

  if (standing === 'here') return share;
  if (standing === 'banned' || standing === 'invited') {
    const banned = standing === 'banned';
    const allowed = banned ? rights.unban : rights.kick;
    const undo = () => command(banned ? 'room.unban' : 'room.kick', { roomId, userId });
    return (
      <>
        <Notice
          title={`${banned ? 'Banned from' : 'Invited to'} ${nameInWords(roomName)}`}
          tone={banned ? 'critical' : undefined}
          facts={facts}
          problem={problem}
          act={
            allowed && (
              <Act busy={busy} onClick={() => run(undo)}>
                {banned ? 'Unban' : 'Cancel invite'}
              </Act>
            )
          }
        />
        {share}
      </>
    );
  }
  // An invitation is also what lets someone in who asked.
  const words = { kicked: 'Kicked from', asking: 'Asked to join', away: 'Not in' }[standing];
  const title = `${words} ${nameInWords(roomName)}`;
  return rights.invite ? (
    <InviteNotice roomId={roomId} userId={userId} standing={standing} title={title} facts={facts} />
  ) : (
    <Notice title={title} facts={facts} />
  );
}
