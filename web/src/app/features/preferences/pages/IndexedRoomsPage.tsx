import React, { useMemo, useState } from 'react';
import { Icon, IconButton, Icons, Input, Switch } from 'folds';
import type { IndexedRoom, RoomSummary } from '../../../../backend/protocol.gen';
import {
  useCommand,
  useStreamItems,
  useStreamStatus,
  useStreamValue,
} from '../../../../backend/hooks';
import type { PageProps } from '../SettingsPlace';
import { Act, Option, PickFromMany } from '../controls';
import { RoomFace } from '../faces';
import { ForgetIndex, ResetIndex, useIndexWords } from '../indexed';
import { useFollow } from '../links';
import { LinkRow, Row, Section } from '../rows';
import { useSetting } from '../../../state/preferences';
import { Problem, useAct } from '../useAct';
import * as css from '../controls.css';

/** From how many rooms on a field to find one by its name helps. */
const MANY = 12;

type Indexed = Pick<RoomSummary, 'roomId' | 'name' | 'avatarUrl'>;

function IndexedRoomRow({
  room,
  status,
  indexing,
}: {
  room: Indexed;
  status: IndexedRoom;
  indexing: boolean;
}) {
  const command = useCommand();
  const words = useIndexWords();
  const picking = useAct();
  const [asking, setAsking] = useState(false);
  const { roomId, name } = room;
  const { picked } = status;
  return (
    <>
      <Row
        before={<RoomFace id={roomId} name={name} picture={room.avatarUrl} />}
        title={name}
        note={words(status)}
        under={picking.problem && <Problem>{picking.problem}</Problem>}
      >
        <Switch
          variant="Primary"
          aria-label={`Fetch all messages of ${name}`}
          value={picked}
          disabled={!indexing}
          // While it is sent it keeps the focus: `disabled` would drop it.
          aria-disabled={picking.busy || undefined}
          onChange={(next) => {
            if (picking.busy) return;
            picking.run(() => command('search.pickRoom', { roomId, picked: next }));
          }}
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
      {asking && <ForgetIndex roomId={roomId} name={name} onClose={() => setAsking(false)} />}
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
  const roomsRead = useStreamStatus('rooms', {}, account) === 'ready';
  const adding = useAct();
  const [added, setAdded] = useState('');
  const [query, setQuery] = useState('');
  const [developer] = useSetting('developerTools');
  const [resetting, setResetting] = useState<'all' | 'again'>();
  const [indexed, others] = useMemo(() => {
    const joined = new Map(
      rooms.filter((room) => room.membership === 'joined').map((room) => [room.roomId, room])
    );
    const known = new Set(index?.rooms.map(({ roomId }) => roomId));
    const byName = (a: Indexed, b: Indexed) =>
      a.name.localeCompare(b.name) || a.roomId.localeCompare(b.roomId);
    return [
      (index?.rooms ?? [])
        .flatMap((status) => {
          // One of a room the account left is there to delete, by its ID.
          const { roomId } = status;
          const gone = roomsRead ? { roomId, name: roomId } : undefined;
          const room: Indexed | undefined = joined.get(roomId) ?? gone;
          return room ? [{ room, status }] : [];
        })
        .sort((a, b) => byName(a.room, b.room)),
      [...joined.values()]
        .filter((room) => room.encrypted && !room.isSpace && !known.has(room.roomId))
        .sort(byName),
    ];
  }, [rooms, roomsRead, index]);
  const wanted = query.trim().toLowerCase();
  const shown = indexed.filter(({ room }) => room.name.toLowerCase().includes(wanted));

  // What is indexed can be seen and deleted while nothing is added to it.
  const off = !!index && !index.enabled;
  return (
    <Section title="Rooms" note="Switched on, a room's older messages are fetched too.">
      {off && (
        <LinkRow
          title="The search index is off for this account"
          onClick={() => follow({ page: 'storage', at: 'index', account })}
        />
      )}
      {!off && others.length > 0 && (
        <Row
          title="Index another room"
          note={adding.busy ? `Adding ${added}…` : 'Fetching all its messages can take a while.'}
          under={adding.problem && <Problem>{adding.problem}</Problem>}
        >
          <PickFromMany
            label="Index another room"
            value=""
            shown="Choose a room"
            placeholder="Find a room"
            options={others.map(({ roomId, name }) => ({ value: roomId, label: name }))}
            find={findRoom}
            onChange={(roomId) => {
              setAdded(others.find((room) => room.roomId === roomId)?.name ?? '');
              adding.run(() => command('search.pickRoom', { roomId, picked: true }));
            }}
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
        <IndexedRoomRow key={room.roomId} room={room} status={status} indexing={!off} />
      ))}
      {!off && index?.roomsKnown && indexed.length === 0 && (
        <Row title="None yet" note="Encrypted rooms appear here once messages arrive in them." />
      )}
      {indexed.length > 0 && shown.length === 0 && <Row title="No indexed room is called that" />}
      {developer && !!index && !index.unavailable && (
        <Row title="The whole index">
          <Act label="Delete the whole index" tone="Critical" onClick={() => setResetting('all')}>
            Delete…
          </Act>
          <Act label="Make the whole index again" onClick={() => setResetting('again')}>
            Make again…
          </Act>
        </Row>
      )}
      {resetting && (
        <ResetIndex keepPicks={resetting === 'again'} onClose={() => setResetting(undefined)} />
      )}
    </Section>
  );
}
