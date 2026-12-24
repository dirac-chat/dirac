import React, { FormEvent, useContext, useMemo, useRef, useState } from 'react';
import classNames from 'classnames';
import { Icon, IconButton, Icons, Text } from 'folds';
import { useCommand } from '../../../backend/hooks';
import type { Membership } from '../../../backend/protocol.gen';
import { Act } from '../../components/act';
import { FullScreenView } from '../../components/FullScreenView';
import { WhosePage } from '../../components/whose-page';
import { HistoryShareNotice } from './HistoryShareNotice';
import { useAlive } from '../../hooks/useAlive';
import { useMembers } from '../../hooks/useMembers';
import { useRoomSummary } from '../../hooks/useRooms';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useSendInvite } from '../../state/hooks/historyShare';
import { touchFocusUi } from '../../utils/touchFocusGuard';
import { BoxWindow } from '../create/BoxWindow';
import * as box from '../create/create.css';
import { escapeCloses, useHeldEscape } from '../create/heldEscape';
import { Person, PeopleFinder, Standing, usePeopleFinder } from '../people-finder';
import { ReadFailuresContext } from '../room/NoticeToasts';
import { Reach } from '../space-rooms/page.css';
import { Outcome, inviteAll, notInvited } from './inviteAll';
import * as css from './invite.css';

const SCOPE = 'invite-people';
const TITLE = 'Invite people';

/** What stands in place of the box to pick someone, for those who are no stranger to the room. */
const STANDING: Partial<Record<Membership, string>> = {
  joined: 'Joined',
  invited: 'Invited',
  banned: 'Banned',
};

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });

/** What became of the invitations sent: who is invited, and who is not and why. */
function Outcomes({
  roomId,
  outcomes,
  nameOf,
}: {
  roomId: string;
  outcomes: Outcome[];
  nameOf: (userId: string) => string;
}) {
  return (
    <ul className={css.Outcomes} aria-live="polite">
      {outcomes.map(({ userId, problem }) => (
        <li key={userId} className={css.Outcome} data-failed={problem !== undefined}>
          <Icon src={problem === undefined ? Icons.Check : Icons.Warning} size="100" />
          <span className={css.OutcomeWords}>
            <Text as="span" size="T300">
              {problem === undefined
                ? `${nameOf(userId)} is invited.`
                : `${nameOf(userId)} was not invited. ${problem}`}
            </Text>
            {problem === undefined && <HistoryShareNotice roomId={roomId} userId={userId} />}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Invites one or several people to a room or a space. */
export function InvitePeople({
  roomId,
  requestClose,
}: {
  roomId: string;
  requestClose: () => void;
}) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const command = useCommand();
  const sendInvite = useSendInvite();
  const reportFailure = useContext(ReadFailuresContext);
  const alive = useAlive();
  const room = useRoomSummary(roomId);
  const members = useMembers(roomId);
  const finder = usePeopleFinder();
  const [chosen, setChosen] = useState<Person[]>([]);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);
  const form = useRef<HTMLFormElement>(null);
  const field = () => form.current?.querySelector<HTMLElement>('[role=combobox]');
  const toField = () => field()?.focus();
  const why = useRef<HTMLInputElement>(null);
  // Escape in a written reason leaves it as it is.
  useHeldEscape(why, chosen.length > 0 && reason ? toField : undefined);
  // The names of everyone picked so far, for what became of it.
  const names = useRef(new Map<string, string>());
  const nameOf = (userId: string) => names.current.get(userId) ?? userId;

  const memberships = useMemo(
    () => new Map(members.map(({ userId, membership }) => [userId, membership])),
    [members]
  );
  const invited = new Set(
    outcomes.filter(({ problem }) => problem === undefined).map(({ userId }) => userId)
  );
  const standing = ({ userId }: Person): Standing => {
    const membership = memberships.get(userId);
    const words = (membership && STANDING[membership]) ?? (invited.has(userId) && 'Invited');
    if (words) return { words, closed: true };
    return { picked: chosen.some((one) => one.userId === userId) };
  };

  const drop = (person: Person) =>
    !busy && setChosen((now) => now.filter((one) => one.userId !== person.userId));
  const pick = (person: Person) => {
    if (busy) return;
    if (chosen.some((one) => one.userId === person.userId)) {
      drop(person);
      return;
    }
    names.current.set(person.userId, person.name);
    setChosen((now) => [...now, person]);
    finder.type('');
  };

  const invite = async (evt: FormEvent) => {
    evt.preventDefault();
    if (busy || chosen.length === 0) return;
    setBusy(true);
    setOutcomes((now) => now.filter(({ problem }) => problem === undefined));
    const given = reason.trim() || undefined;
    const run = (userIds: string[], told: (outcome: Outcome) => void) =>
      inviteAll(
        userIds,
        (userId) =>
          sendInvite(roomId, userId, async () => {
            const { history } = await command('room.invite', { roomId, userId, reason: given });
            return history;
          }),
        told,
        pause
      );
    // Those who were not invited, and nobody saw it here.
    const missed: Outcome[] = [];
    const key = JSON.stringify(['invite', roomId, ...chosen.map(({ userId }) => userId)]);
    const tellMissed = (failed: Outcome[]) =>
      failed.length > 0 &&
      reportFailure(key, {
        lasts: true,
        message: notInvited(failed, nameOf, room?.name),
        retry: async () => {
          reportFailure(key);
          const again: Outcome[] = [];
          await run(
            failed.map(({ userId }) => userId),
            (outcome) => outcome.problem !== undefined && again.push(outcome)
          );
          tellMissed(again);
        },
      });
    // Closing the box stops nothing: those picked are invited all the same.
    await run(
      chosen.map(({ userId }) => userId),
      (outcome) => {
        if (!alive()) {
          if (outcome.problem !== undefined) missed.push(outcome);
          return;
        }
        setOutcomes((now) => [...now, outcome]);
        if (outcome.problem !== undefined) return;
        setChosen((now) => now.filter(({ userId }) => userId !== outcome.userId));
      }
    );
    tellMissed(missed);
    if (!alive()) return;
    setBusy(false);
    // The button pressed may have nobody left to invite.
    if (!touchFocusUi()) toField();
  };

  const several = chosen.length > 1 ? ` ${chosen.length} people` : '';
  const content = (
    <form ref={form} className={box.Box} onSubmit={invite}>
      <header className={box.Head}>
        <div className={box.HeadWords}>
          <Text as="h2" size="H4" className={box.Title} truncate>
            {TITLE}
          </Text>
          {room && (
            <Text size="T200" priority="300" className={css.To}>
              <span>To </span>
              {/* Of its own: a name written from right to left is cut at its end then. */}
              <Text as="span" size="Inherit" truncate>
                {room.name}
              </Text>
            </Text>
          )}
        </div>
        <WhosePage phone={phone} />
        <IconButton
          type="button"
          size="300"
          radii="300"
          variant="Surface"
          fill="None"
          aria-label="Close"
          onClick={requestClose}
        >
          <Icon src={Icons.Cross} />
        </IconButton>
      </header>
      <div className={classNames(box.Middle, css.Middle)}>
        <PeopleFinder
          finder={finder}
          label={room ? `Invite to ${room.name}` : TITLE}
          standing={standing}
          onPick={pick}
          chosen={chosen}
          onDrop={drop}
        />
      </div>
      <div className={classNames(box.Foot, css.Foot)}>
        {outcomes.length > 0 && <Outcomes roomId={roomId} outcomes={outcomes} nameOf={nameOf} />}
        {chosen.length > 0 && (
          <div className={classNames(box.Field, box.FieldLow, css.Reason)}>
            <input
              ref={why}
              className={box.Input}
              aria-label="Reason (optional)"
              placeholder="Reason (optional)"
              value={reason}
              readOnly={busy}
              onChange={(evt) => setReason(evt.target.value)}
            />
          </div>
        )}
        <div className={classNames(box.Acts, Reach)}>
          <Act onClick={requestClose}>{outcomes.length > 0 ? 'Close' : 'Cancel'}</Act>
          <Act tone="Primary" submit busy={busy} disabled={chosen.length === 0}>
            {`Invite${several}`}
          </Act>
        </div>
      </div>
    </form>
  );

  if (!phone) {
    return (
      // With someone picked, a press beside it does not close it.
      <BoxWindow
        label={TITLE}
        scope={SCOPE}
        className={css.Frame}
        closesBeside={chosen.length === 0}
        startAt={field}
        onClose={requestClose}
      >
        {content}
      </BoxWindow>
    );
  }
  return (
    <FullScreenView
      label={TITLE}
      scope={SCOPE}
      requestClose={requestClose}
      variant="Surface"
      escapeCloses={escapeCloses}
    >
      {content}
    </FullScreenView>
  );
}
