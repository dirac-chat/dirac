import React, { useMemo, useState } from 'react';
import { Icon, IconButton, Icons, Input, Switch } from 'folds';
import type { IndexedRoom, RoomSummary } from '../../../../backend/protocol.gen';
import { useCommand, useStreamItems, useStreamValue } from '../../../../backend/hooks';
import type { PageProps } from '../SettingsPlace';
import { Option, PickFromMany } from '../controls';
import { RoomFace } from '../faces';
import { useFollow } from '../links';
import { Question } from '../Question';
import { LinkRow, Row, Section } from '../rows';
import { Problem, useAct } from '../useAct';
import { useDates } from '../useDates';
import * as css from '../controls.css';

/** From how many rooms on a field to find one by its name helps. */
const MANY = 12;

const counted = (count: number, one: string, many: string) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

const historyWords = ({ history, error }: IndexedRoom): string | undefined => {
  switch (history) {
    case 'fetching':
      return 'Fetching older ones.';
    case 'retrying':
      return `Fetching older ones failed and is tried again${error ? `: ${error}` : '.'}`;
    case 'complete':
      return 'Everything is in.';
    case 'incomplete':
      return 'Some older ones could not be fetched.';
    default:
      return 'Only what this device has seen.';
  }
};

const keysWords = ({ waitingForKeys, missing }: IndexedRoom): string | undefined => {
  const words = [
    waitingForKeys > 0 && `${counted(waitingForKeys, 'waits', 'wait')} for a key`,
    missing > 0 && `${missing.toLocaleString()} had no key and were left out`,
  ].filter(Boolean);
  return words.length > 0 ? `${words.join(', ')}.` : undefined;
};

function IndexedRoomRow({ room, status }: { room: RoomSummary; status: IndexedRoom }) {
  const command = useCommand();
  const { day } = useDates();
  const picking = useAct();
  const forgetting = useAct();
  const [asking, setAsking] = useState(false);
  const { roomId, name } = room;
  const { messages, oldest, picked } = status;
  const since = oldest === undefined ? '' : ` back to ${day(oldest)}`;
  return (
    <>
      <Row
        before={<RoomFace id={roomId} name={name} picture={room.avatarUrl} />}
        title={name}
        note={[
          `${counted(messages, 'message', 'messages')}${since}.`,
          historyWords(status),
          keysWords(status),
        ]
          .filter(Boolean)
          .join(' ')}
        under={picking.problem && <Problem>{picking.problem}</Problem>}
      >
        <Switch
          variant="Primary"
          aria-label={`Fetch all messages of ${name}`}
          value={picked}
          disabled={picking.busy}
          onChange={(next) =>
            picking.run(() => command('search.pickRoom', { roomId, picked: next }))
          }
        />
        <IconButton
          size="300"
          radii="400"
          variant="Surface"
          fill="None"
          aria-label={`Delete the index of ${name}`}
          onClick={() => setAsking(true)}
        >
          <Icon src={Icons.Delete} size="100" />
        </IconButton>
      </Row>
      {asking && (
        <Question
          title="Delete This Room's Index?"
          act="Delete"
          doing={forgetting}
          onAct={async () => {
            if (await forgetting.run(() => command('search.forgetRoom', { roomId }))) {
              setAsking(false);
            }
          }}
          onClose={() => setAsking(false)}
        >
          Messages of {name} are then not found any more on this device. The messages themselves
          stay. You can index the room again.
        </Question>
      )}
    </>
  );
}

const findRoom = ({ label }: Option, query: string) =>
  label.toLowerCase().includes(query.trim().toLowerCase());

/** The encrypted rooms an account can search on this device, and how far back. */
export function IndexedRoomsPage({ who }: PageProps) {
  const command = useCommand();
  const follow = useFollow();
  const { account } = who;
  const index = useStreamValue('searchIndex', {}, account);
  const rooms = useStreamItems('rooms', {}, account);
  const adding = useAct();
  const [query, setQuery] = useState('');
  const [indexed, others] = useMemo(() => {
    const joined = new Map(
      rooms.filter((room) => room.membership === 'joined').map((room) => [room.roomId, room])
    );
    const known = new Set(index?.rooms.map(({ roomId }) => roomId));
    const byName = (a: RoomSummary, b: RoomSummary) =>
      a.name.localeCompare(b.name) || a.roomId.localeCompare(b.roomId);
    return [
      (index?.rooms ?? [])
        .flatMap((status) => {
          const room = joined.get(status.roomId);
          return room ? [{ room, status }] : [];
        })
        .sort((a, b) => byName(a.room, b.room)),
      [...joined.values()]
        .filter((room) => room.encrypted && !room.isSpace && !known.has(room.roomId))
        .sort(byName),
    ];
  }, [rooms, index]);
  const wanted = query.trim().toLowerCase();
  const shown = indexed.filter(({ room }) => room.name.toLowerCase().includes(wanted));

  if (index && !index.enabled) {
    return (
      <Section title="Rooms">
        <LinkRow
          title="The search index is off for this account"
          note="Turn it on in Storage to choose rooms."
          onClick={() => follow({ page: 'storage', at: 'index', account })}
        />
      </Section>
    );
  }
  return (
    <Section
      title="Rooms"
      note="New messages are indexed as they arrive. With the switch on, Dirac also fetches the older ones."
    >
      {others.length > 0 && (
        <Row
          title="Index another room"
          note="Dirac fetches all its messages, which can take a while."
          under={adding.problem && <Problem>{adding.problem}</Problem>}
        >
          <PickFromMany
            label="Index another room"
            value=""
            shown="Choose a room"
            placeholder="Find a room"
            options={others.map(({ roomId, name }) => ({ value: roomId, label: name }))}
            find={findRoom}
            onChange={(roomId) =>
              adding.run(() => command('search.pickRoom', { roomId, picked: true }))
            }
          />
        </Row>
      )}
      {indexed.length > MANY && (
        <div className={css.WideField}>
          <Input
            variant="Secondary"
            size="400"
            radii="400"
            aria-label="Find an indexed room"
            placeholder="Find an indexed room"
            value={query}
            before={<Icon size="100" src={Icons.Search} />}
            onChange={(evt: React.ChangeEvent<HTMLInputElement>) => setQuery(evt.target.value)}
          />
        </div>
      )}
      {shown.map(({ room, status }) => (
        <IndexedRoomRow key={room.roomId} room={room} status={status} />
      ))}
      {index?.roomsKnown && indexed.length === 0 && (
        <Row title="None yet" note="Encrypted rooms appear here once messages arrive in them." />
      )}
      {indexed.length > 0 && shown.length === 0 && <Row title="No indexed room is called that" />}
    </Section>
  );
}
