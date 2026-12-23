import React, { FormEventHandler, useMemo, useState } from 'react';
import { Icons, Input, Text, toRem } from 'folds';
import { useAtomValue } from 'jotai';
import type { AccountSummary } from '../../../../backend/protocol.gen';
import { useEncUrlPreview } from '../../../state/hooks/encUrlPreview';
import { HIDDEN_ROOM_MEDIA_PREFIX } from '../../../state/hiddenMedia';
import { useHiddenMediaAtom } from '../../../state/hooks/hiddenMedia';
import {
  HIDDEN_MEDIA_SYNC_COPY,
  useHiddenMediaSyncController,
} from '../../../state/hooks/hiddenMediaSync';
import { isUserId } from '../../../utils/matrix';
import type { PageProps } from '../SettingsPlace';
import { JoinList } from '../JoinList';
import { Act, Flag } from '../controls';
import { PersonFace, RoomFace } from '../faces';
import { useFollow } from '../links';
import { LinkRow, Mark, Row, Section, Spot, Toggle } from '../rows';
import { useSetting } from '../store';
import { Problem, useAct } from '../useAct';
import { Person, PersonFlag, usePeople } from '../usePeople';
import { useRoomsOf } from './OwnRooms';
import * as controls from '../controls.css';
import * as css from '../rows.css';

function ActivitySections({ who }: { who: AccountSummary }) {
  const [activity, setActivity] = useSetting('shareActivity', who.account);
  const [presence, setPresence] = useSetting('showPresence', who.account);
  return (
    <>
      <Section title="What others see" mark={<Mark kind="sealed" />}>
        <Toggle
          s="activity"
          note={
            activity
              ? undefined
              : 'Others do not see when you are typing or how far you have read. You do not see when they type.'
          }
          value={activity}
          onChange={setActivity}
        />
      </Section>
      <Section title="What you see">
        <Toggle s="presence" value={presence} onChange={setPresence} />
      </Section>
    </>
  );
}

function PreviewSection() {
  const follow = useFollow();
  const [{ show }, choose] = useEncUrlPreview();
  return (
    <Section title="Links in encrypted rooms" mark={<Mark kind="sealed" />}>
      <Toggle s="encryptedPreviews" value={show} onChange={choose} />
      <LinkRow
        title="Previews in other rooms"
        note="In Messages, for all your chats."
        onClick={() => follow({ page: 'messages', at: 'previews' }, 'encryptedPreviews')}
      />
    </Section>
  );
}

const FLAGS = [
  { flag: 'blocked', name: 'Blocked', icon: Icons.Prohibited },
  { flag: 'media', name: 'Media hidden', icon: Icons.EyeBlind },
  { flag: 'mentions', name: 'Mentions quiet', icon: Icons.BellMute },
] as const;

function PersonRow({
  person,
  change,
}: {
  person: Person;
  change: (id: string, flag: PersonFlag, on: boolean) => Promise<void>;
}) {
  const changing = useAct();
  return (
    <Row
      before={<PersonFace id={person.id} name={person.name} picture={person.picture} size={36} />}
      title={person.name}
      note={person.id}
      below
      under={changing.problem && <Problem>{changing.problem}</Problem>}
    >
      {FLAGS.map(({ flag, name, icon }) => (
        <Flag
          key={flag}
          on={person[flag]}
          icon={icon}
          label={`${person.name}: ${name}`}
          busy={changing.busy}
          onChange={(on) => changing.run(() => change(person.id, flag, on))}
        >
          {name}
        </Flag>
      ))}
    </Row>
  );
}

function PeopleSection({ who }: { who: AccountSummary }) {
  const { people, change, add } = usePeople();
  const controller = useHiddenMediaSyncController();
  const adding = useAct();
  const [typed, setTyped] = useState('');
  const [wrong, setWrong] = useState<string>();
  const submit: FormEventHandler = async (evt) => {
    evt.preventDefault();
    const id = typed.trim();
    if (!isUserId(id)) {
      setWrong('A Matrix ID looks like @someone:example.org.');
      return;
    }
    if (id === who.account) {
      setWrong('That is you.');
      return;
    }
    setWrong(undefined);
    if (await adding.run(() => add(id))) setTyped('');
  };
  const problem = wrong ?? adding.problem;
  return (
    <Section title="People" note="Also in the menu of each person. They are not told.">
      <JoinList controller={controller} copy={HIDDEN_MEDIA_SYNC_COPY} />
      <Spot s="people">
        <form className={css.Row} onSubmit={submit}>
          <div className={controls.Field}>
            <Input
              variant="Secondary"
              size="400"
              radii="400"
              placeholder="@someone:example.org"
              aria-label="Matrix ID of someone to block"
              aria-invalid={!!problem || undefined}
              autoCapitalize="off"
              autoComplete="off"
              spellCheck={false}
              value={typed}
              onChange={(evt: React.ChangeEvent<HTMLInputElement>) => {
                setTyped(evt.target.value);
                setWrong(undefined);
              }}
            />
          </div>
          <Act submit icon={Icons.Plus} label="Add and block" busy={adding.busy}>
            Add
          </Act>
          {problem && <Problem>{problem}</Problem>}
        </form>
      </Spot>
      {people.map((person) => (
        <PersonRow key={person.id} person={person} change={change} />
      ))}
      <Text size="T200" priority="300" style={{ paddingTop: toRem(10) }}>
        Blocked: you see none of their messages and invites. Media hidden: their pictures are
        blurred until you press them. Mentions quiet: a mention by them does not notify you.
      </Text>
    </Section>
  );
}

function HiddenRoomsSection({ who }: { who: AccountSummary }) {
  const follow = useFollow();
  const hidden = useAtomValue(useHiddenMediaAtom());
  const ids = useMemo(
    () =>
      [...hidden]
        .filter((key) => key.startsWith(HIDDEN_ROOM_MEDIA_PREFIX))
        .map((key) => key.slice(HIDDEN_ROOM_MEDIA_PREFIX.length)),
    [hidden]
  );
  const rooms = useRoomsOf(who.account, ids);
  return (
    <Section title="Rooms without media" note="Pictures there wait for a press.">
      <Spot s="hiddenRooms">
        {rooms.length === 0 && <Row title="None" />}
        {rooms.map((room) => (
          <LinkRow
            key={room.roomId}
            before={<RoomFace id={room.roomId} name={room.name} picture={room.avatarUrl} />}
            title={room.name}
            onClick={() =>
              follow({ room: room.roomId, page: 'mine-media', account: who.account }, 'hiddenRooms')
            }
          />
        ))}
      </Spot>
    </Section>
  );
}

/** What others see of an account, and what it keeps from itself. */
export function PrivacyPage({ who }: PageProps) {
  return (
    <>
      <ActivitySections who={who} />
      <PreviewSection />
      <PeopleSection who={who} />
      <HiddenRoomsSection who={who} />
    </>
  );
}
