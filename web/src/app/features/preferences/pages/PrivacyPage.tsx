import React, { FormEventHandler, useMemo, useState } from 'react';
import { Box, Icons, Input } from 'folds';
import { useAtomValue } from 'jotai';
import type { AccountSummary } from '../../../../backend/protocol.gen';
import { fxTwitterAskerNote } from '../../../components/url-preview/twitterUrl';
import { useOwnPresence } from '../../../hooks/useUserPresence';
import { HIDDEN_ROOM_MEDIA_PREFIX } from '../../../state/hiddenMedia';
import { useHiddenMediaAtom } from '../../../state/hooks/hiddenMedia';
import {
  HIDDEN_MEDIA_SYNC_COPY,
  useHiddenMediaSyncController,
} from '../../../state/hooks/hiddenMediaSync';
import { useSetting } from '../../../state/preferences';
import { isUserId } from '../../../utils/matrix';
import type { PageProps } from '../SettingsPlace';
import { JoinList } from '../JoinList';
import { SealedMark, WhyLocked, useSharedNote } from '../Kept';
import { Act, Flag, Pick } from '../controls';
import { PersonFace, RoomFace } from '../faces';
import { useFollow } from '../links';
import { LinkRow, Row, Section, Spot, Toggle } from '../rows';
import { Problem, useAct } from '../useAct';
import { Person, PersonFlag, usePeople } from '../usePeople';
import { useRoomsOf } from './OwnRooms';
import * as controls from '../controls.css';
import * as css from '../rows.css';

/** What the homeserver makes of the account's own presence, where that is not as wished. */
const usePresenceNote = (): string | undefined => {
  const own = useOwnPresence();
  if (own?.disabled) return 'Your homeserver has this turned off: it tells nobody who is online.';
  if (own?.untold) {
    return 'Your homeserver is not taking your own status right now. Others may see you as offline.';
  }
  return undefined;
};

function ActivitySections({ who, accounts }: PageProps) {
  const shared = useSharedNote(accounts);
  const [activity, setActivity] = useSetting('activity', who.account);
  const [presence, setPresence] = useSetting('whoIsOnline', who.account);
  const presenceNote = usePresenceNote();
  return (
    <>
      <Section
        title="What others see"
        note={shared}
        mark={<SealedMark name="activity" account={who.account} />}
      >
        <Toggle s="activity" value={activity} onChange={setActivity} />
      </Section>
      <Section title="What you see" note={shared}>
        <Toggle s="presence" note={presenceNote} value={presence} onChange={setPresence} />
      </Section>
    </>
  );
}

function PreviewSection({ who }: { who: AccountSummary }) {
  const follow = useFollow();
  const [previews, setPreviews] = useSetting('encryptedPreviews', who.account);
  return (
    <Section
      title="Links in encrypted rooms"
      mark={<SealedMark name="encryptedPreviews" account={who.account} />}
    >
      <Toggle
        s="encryptedPreviews"
        value={previews}
        onChange={setPreviews}
        note={['Your homeserver then learns the links.', fxTwitterAskerNote()]
          .filter(Boolean)
          .join(' ')}
      />
      <LinkRow
        title="Previews in other rooms"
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
const ADD_AS = FLAGS.map(({ flag, name }) => ({ value: flag, label: name }));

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
      name={person.id}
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
  const [as, setAs] = useState<PersonFlag>('blocked');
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
    // Somebody else typed meanwhile is still to be added.
    if (await adding.run(() => add(id, as))) setTyped((now) => (now === typed ? '' : now));
  };
  const problem = wrong ?? adding.problem;
  return (
    <Section title="People" note="They are not told.">
      <JoinList controller={controller} copy={HIDDEN_MEDIA_SYNC_COPY} />
      <Spot s="people">
        <form className={css.Row} onSubmit={submit}>
          <div className={controls.Field}>
            <Input
              variant="Secondary"
              size="400"
              radii="400"
              placeholder="@someone:example.org"
              aria-label="Matrix ID of someone to add"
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
          <Box alignItems="Center" gap="200" shrink="No">
            <Pick label="Add as" value={as} options={ADD_AS} onChange={setAs} />
            <Act submit icon={Icons.Plus} busy={adding.busy}>
              Add
            </Act>
          </Box>
          {problem && <Problem>{problem}</Problem>}
        </form>
      </Spot>
      {people.map((person) => (
        <PersonRow key={person.id} person={person} change={change} />
      ))}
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
    <Section title="Rooms without media">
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
export function PrivacyPage({ who, accounts }: PageProps) {
  return (
    <>
      <WhyLocked name="activity" account={who.account} />
      <ActivitySections who={who} accounts={accounts} />
      <PreviewSection who={who} />
      <PeopleSection who={who} />
      <HiddenRoomsSection who={who} />
    </>
  );
}
