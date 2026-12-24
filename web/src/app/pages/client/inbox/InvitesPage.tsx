import React, { ReactNode, useId, useRef, useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import { useCommand } from '../../../../backend/hooks';
import { Act } from '../../../components/act';
import { useIgnoredUsers } from '../../../hooks/useIgnoredUsers';
import { MeantPresses, useMeantPress } from '../../../hooks/useMeantPress';
import { useReportRoomSupported } from '../../../hooks/useReportRoomSupported';
import { rateLimited } from '../../../utils/rateLimited';
import { reasonOf } from '../../../utils/reasonOf';
import { InviteRow } from './InviteRow';
import { InviteGroup, Invitation, NOBODY } from './invitations';
import { InboxPage, Nothing, WaitingRows } from './parts';
import { useInvitations } from './useInvitations';
import { Answers, useInviteActs } from './useInviteActs';
import * as css from './inbox.css';

/** Invitations of one kind under their heading. */
function InviteSection({
  title,
  count,
  folded,
  onFold,
  acts,
  offered = '',
  mainAct,
  children,
}: {
  title: string;
  count: number;
  folded?: boolean;
  /** Absent for a group that is always open. */
  onFold?: () => void;
  /** Beside the heading, or in a line under it on a narrow page. */
  acts?: ReactNode;
  /** Names which of them there are, where that changes. */
  offered?: string;
  /** Always beside the heading. */
  mainAct?: ReactNode;
  children?: ReactNode;
}) {
  const id = useId();
  const onlyMeant = useMeantPress(offered);
  const words = (
    <>
      <Text as="span" id={id} size="H5" truncate>
        {title}
      </Text>
      <Text as="span" size="T200" className={css.Quiet}>
        {count}
      </Text>
    </>
  );
  return (
    <section className={css.Group} aria-labelledby={id} onClickCapture={onlyMeant}>
      <div className={css.Heading}>
        <h2 className={css.HeadingWords}>
          {onFold ? (
            <button type="button" className={css.Fold} aria-expanded={!folded} onClick={onFold}>
              <Icon
                className={css.Arrow}
                src={folded ? Icons.ChevronRight : Icons.ChevronBottom}
                size="100"
              />
              {words}
            </button>
          ) : (
            words
          )}
        </h2>
        {acts && <div className={css.Beside}>{acts}</div>}
        {mainAct}
      </div>
      {acts && <div className={css.Under}>{acts}</div>}
      {children}
    </section>
  );
}

/** What can be done about all of the likely spam: blocking who sent it, and telling the server. */
const useSpamActs = (spam: readonly Invitation[]) => {
  const command = useCommand();
  const ignored = useIgnoredUsers();
  const reportPath = useReportRoomSupported();
  const [doing, setDoing] = useState<'block' | 'report'>();
  const [problem, setProblem] = useState<string>();
  const [reported, setReported] = useState<ReadonlySet<string>>(new Set());

  const senders = Array.from(new Set(spam.map(({ senderId }) => senderId))).filter(
    (senderId) => senderId !== NOBODY && !ignored.includes(senderId)
  );
  const unreported = spam.map(({ roomId }) => roomId).filter((roomId) => !reported.has(roomId));

  const run = async (what: 'block' | 'report', act: () => Promise<unknown>) => {
    setDoing(what);
    setProblem(undefined);
    try {
      await act();
    } catch (error) {
      setProblem(reasonOf(error));
    }
    setDoing(undefined);
  };
  const block = () => run('block', () => command('user.ignore', { userIds: senders }));
  const report = () =>
    run('report', async () => {
      if (!reportPath) return;
      let failure: unknown;
      const done = new Set<string>();
      await rateLimited(unreported, async (roomId) => {
        try {
          await command('raw.request', {
            method: 'POST',
            path: reportPath(roomId),
            body: { reason: 'Spam Invite' },
          });
          done.add(roomId);
        } catch (error) {
          failure = error;
          throw error;
        }
      });
      setReported((last) => new Set([...last, ...done]));
      if (done.size < unreported.length) throw failure;
    });

  const all = spam.length === 1 ? '' : ' all';
  const acts = (
    <>
      {senders.length > 0 && (
        <Act acts busy={doing === 'block'} disabled={doing !== undefined} onClick={block}>
          {`Block${all}`}
        </Act>
      )}
      {reportPath && unreported.length > 0 && (
        <Act acts busy={doing === 'report'} disabled={doing !== undefined} onClick={report}>
          {`Report${all}`}
        </Act>
      )}
    </>
  );
  const reports = reportPath !== undefined && unreported.length > 0;
  const some = senders.length > 0 || reports;
  return { acts: some && acts, offered: `${senders.length > 0} ${reports}`, problem };
};

/** Likely spam, folded until someone looks: what is asked for it is asked only when there is some. */
function SpamSection({
  spam,
  answers,
  declineAll,
  children,
}: {
  spam: Invitation[];
  answers: Answers;
  declineAll: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const { acts, offered, problem } = useSpamActs(spam);
  // Folded, the rows cannot say why they were not declined.
  const unsaid = spam.map(({ roomId }) => answers.get(roomId)?.problem).find(Boolean);
  const shown = open ? problem : unsaid;
  return (
    <InviteSection
      title="Spam"
      count={spam.length}
      folded={!open}
      onFold={() => setOpen(!open)}
      acts={open && acts}
      offered={offered}
      mainAct={declineAll}
    >
      {shown !== undefined && (
        <Text as="p" size="T200" className={css.GroupProblem} role="alert">
          {shown}
        </Text>
      )}
      {open && children}
    </InviteSection>
  );
}

/**
 * Every invitation on one page: those from people one shares a room with
 * first, likely spam last and folded.
 */
export function Invites() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { known, unknown, spam, pending, ready } = useInvitations();
  const all = [...known, ...unknown, ...spam, ...pending];
  const { answers, accept, decline } = useInviteActs(all);

  const rows = (invitations: Invitation[], group: InviteGroup) => (
    <ul className={css.List}>
      {invitations.map((invitation) => (
        <InviteRow
          key={invitation.roomId}
          invitation={invitation}
          group={group}
          answering={answers.get(invitation.roomId)}
          onAccept={() => accept(invitation)}
          onDecline={() => decline([invitation])}
        />
      ))}
    </ul>
  );
  const declineAll = (invitations: Invitation[], label: string) => {
    const declining = invitations.every(({ roomId }) => answers.get(roomId)?.decline);
    return (
      <Act acts busy={declining} label={label} onClick={() => decline(invitations)}>
        Decline all
      </Act>
    );
  };

  return (
    // The next one takes the place of one that is answered.
    <MeantPresses offered={all.map(({ roomId }) => roomId)}>
      <InboxPage title="Invites" icon={Icons.Mail} testId="inbox-invites" scrollRef={scrollRef}>
        {ready && all.length === 0 && <Nothing>No invitations</Nothing>}
        {!ready && all.length === 0 && <WaitingRows label="Loading invitations" />}
        {known.length > 0 && (
          <InviteSection title="From people you know" count={known.length}>
            {rows(known, 'known')}
          </InviteSection>
        )}
        {unknown.length > 0 && (
          <InviteSection
            title="From people you share no room with"
            count={unknown.length}
            acts={
              unknown.length > 1 &&
              declineAll(unknown, 'Decline all from people you share no room with')
            }
          >
            {rows(unknown, 'unknown')}
          </InviteSection>
        )}
        {pending.length > 0 && <WaitingRows count={pending.length} label="Loading invitations" />}
        {spam.length > 0 && (
          <SpamSection
            spam={spam}
            answers={answers}
            declineAll={declineAll(spam, 'Decline all spam')}
          >
            {rows(spam, 'spam')}
          </SpamSection>
        )}
      </InboxPage>
    </MeantPresses>
  );
}
