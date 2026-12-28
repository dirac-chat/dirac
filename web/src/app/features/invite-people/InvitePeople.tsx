import React, { FormEvent, useMemo, useRef, useState } from 'react';
import classNames from 'classnames';
import { Icon, IconButton, Icons, Text } from 'folds';
import { useCommand } from '../../../backend/hooks';
import type { Membership } from '../../../backend/protocol.gen';
import { Act } from '../../components/act';
import { FullScreenView } from '../../components/FullScreenView';
import { WhosePage } from '../../components/whose-page';
import { HistoryShareNotice } from './HistoryShareNotice';
import { useAlive } from '../../hooks/useAlive';
import { nameWithId, useMembers } from '../../hooks/useMembers';
import { useNamesShared } from '../../hooks/useNamesShared';
import { useRoomSummary } from '../../hooks/useRooms';
import { useFrameAsOpened } from '../../hooks/useFrameAsOpened';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useSendInvite } from '../../state/hooks/historyShare';
import { touchFocusUi } from '../../utils/touchFocusGuard';
import { BoxWindow } from '../create/BoxWindow';
import * as box from '../create/create.css';
import { escapeCloses, useHeldEscape } from '../create/heldEscape';
import { Person, PeopleFinder, Standing, usePeopleFinder } from '../people-finder';
import { Reach } from '../space-rooms/page.css';
import { Outcome, inviteAll } from './inviteAll';
import * as css from './invite.css';
import { nameInWords } from '../../utils/nameInWords';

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
                ? `${nameInWords(nameOf(userId))} is invited.`
                : `${nameInWords(nameOf(userId))} was not invited. ${problem}`}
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
  const asPage = useFrameAsOpened(phone);
  const command = useCommand();
  const sendInvite = useSendInvite();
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
  // Compared with the room's members and everyone the finder shows.
  const picked = [...names.current].map(([userId, name]) => ({ userId, name }));
  const shared = useNamesShared(
    picked.length > 0
      ? [...finder.known, ...(finder.others ?? []), ...picked].map(({ userId, name }) => ({
          userId,
          displayName: name,
        }))
      : [],
    roomId
  );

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
    // Closing the box stops nothing: those picked are invited all the same.
    await inviteAll(
      chosen.map(({ userId }) => userId),
      (userId) =>
        sendInvite(roomId, userId, async () => {
          const { history } = await command('room.invite', { roomId, userId, reason: given });
          return history;
        }),
      (outcome) => {
        if (!alive()) return;
        setOutcomes((now) => [...now, outcome]);
        if (outcome.problem !== undefined) return;
        setChosen((now) => now.filter(({ userId }) => userId !== outcome.userId));
      },
      pause
    );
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
            <Text size="T200" priority="300" truncate>
              {`To ${room.name}`}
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
          shared={shared}
        />
      </div>
      <div className={classNames(box.Foot, css.Foot)}>
        {outcomes.length > 0 && (
          <Outcomes
            roomId={roomId}
            outcomes={outcomes}
            nameOf={(userId) =>
              nameWithId(names.current.get(userId) ?? userId, userId, shared.has(userId))
            }
          />
        )}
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

  if (!asPage) {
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
      boxed="400"
    >
      {content}
    </FullScreenView>
  );
}
