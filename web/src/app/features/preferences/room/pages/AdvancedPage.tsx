import React, { useState } from 'react';
import { Icons } from 'folds';
import type { JsonValue } from '../../../../../backend/protocol.gen';
import { useAccount, useCommand, useSignIn, useStreamItems } from '../../../../../backend/hooks';
import { StateEvent } from '../../../../../types/matrix/room';
import { useKeptRead } from '../../../../hooks/useKeptRead';
import { useRoomSummary } from '../../../../hooks/useRooms';
import { useTimeoutToggle } from '../../../../hooks/useTimeoutToggle';
import { copyText } from '../../../../utils/dom';
import { tombstoneText } from '../../../../utils/tombstone';
import { Act } from '../../controls';
import { EventList, ListedEvent } from '../../developer/EventList';
import { JsonDialog } from '../../developer/JsonDialog';
import { useAllowed } from '../../homeserver';
import { Row, Section, StateIcon } from '../../rows';
import { useSetting } from '../../../../state/preferences';
import { Problem, useAct } from '../../useAct';
import { useRoomHere, useStateContent } from '../room';
import { Upgrade } from '../Upgrade';
import { useGoTo } from '../useGoTo';
import { isNewest, versionsOf } from '../versions';

function IdRow() {
  const { room, what } = useRoomHere();
  const [copied, setCopied] = useTimeoutToggle();
  const copying = useAct();
  return (
    <Row
      title="ID"
      note={room.roomId}
      under={copying.problem && <Problem>{copying.problem}</Problem>}
    >
      <Act
        icon={Icons.File}
        label={`Copy the ID of this ${what}`}
        onClick={() =>
          copying.run(async () => {
            if (!(await copyText(room.roomId))) throw new Error('It could not be copied.');
            setCopied();
          })
        }
      >
        {copied ? 'Copied' : 'Copy'}
      </Act>
    </Row>
  );
}

/** The room that took the place of this one, which is joined first if need be. */
function Replaced({ successor }: { successor?: string }) {
  const { room, what } = useRoomHere();
  const { roomId } = room;
  const command = useCommand();
  const goTo = useGoTo();
  const joining = useAct();
  const tombstone = useStateContent(StateEvent.RoomTombstone);
  const inIt = useRoomSummary(successor ?? '')?.membership === 'joined';
  const open = async () => {
    if (!successor) return;
    let next = successor;
    const there =
      inIt ||
      (await joining.run(async () => {
        // The servers of the old one are those that know the new one.
        const via = await command('room.via', { roomId }).catch(() => [] as string[]);
        next = (await command('room.join', { idOrAlias: successor, via })).roomId;
      }));
    if (there) goTo(next);
  };
  return (
    <Row
      title={`This ${what} was replaced`}
      note={tombstoneText(undefined, tombstone?.body)}
      under={joining.problem && <Problem>{joining.problem}</Problem>}
    >
      {successor && (
        <Act busy={joining.busy} onClick={open}>
          {inIt ? `Open the new ${what}` : `Join the new ${what}`}
        </Act>
      )}
    </Row>
  );
}

function VersionRow() {
  const { can, what, details, room } = useRoomHere();
  const allowed = useAllowed();
  const versions = versionsOf(allowed);
  const [asking, setAsking] = useState(false);
  const version = details?.version ?? '1';
  let note = `Version ${version}`;
  if (allowed?.['m.room_versions']) {
    note += isNewest(version, versions)
      ? ', the newest your homeserver has.'
      : `. Your homeserver makes new ones in version ${versions.preferred}.`;
  }
  const replaced = room.tombstoned || !!room.successor;
  return (
    <>
      <Row title="Version" note={note}>
        {!replaced && can.stateEvent(StateEvent.RoomTombstone) && (
          <Act label={`Upgrade this ${what}`} onClick={() => setAsking(true)}>
            Upgrade…
          </Act>
        )}
      </Row>
      {asking && <Upgrade onClose={() => setAsking(false)} onDone={() => setAsking(false)} />}
    </>
  );
}

function SendEvent() {
  const { room } = useRoomHere();
  const command = useCommand();
  const [open, setOpen] = useState(false);
  return (
    <Row title="Send an event">
      <Act label="Write an event" onClick={() => setOpen(true)}>
        Write…
      </Act>
      {open && (
        <JsonDialog
          title="New Event"
          named={{ type: '' }}
          names={['type']}
          content={{}}
          save="Send"
          onSave={({ type, content }) =>
            command('timeline.sendConfirmed', { roomId: room.roomId, eventType: type, content })
          }
          onClose={() => setOpen(false)}
        />
      )}
    </Row>
  );
}

type StateEventJson = { type?: unknown; state_key?: unknown; content?: unknown };

/** `entries` with the event given in place of the one it took the place of. */
const withEvent = (entries: ListedEvent[], set: ListedEvent): ListedEvent[] => {
  const same = (one: ListedEvent) => one.type === set.type && one.stateKey === set.stateKey;
  return entries.some(same) ? entries.map((one) => (same(one) ? set : one)) : [...entries, set];
};

/** Everything set for the room, read from the homeserver once it is asked for. */
function State() {
  const { room, can } = useRoomHere();
  const { roomId } = room;
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const [asked, setAsked] = useState(false);
  // What was set here since the state was read, which may not be read again.
  const [set, setSet] = useState<{ since?: ListedEvent[]; events: ListedEvent[] }>({ events: [] });
  const state = useKeptRead({
    view: [account, signIn ?? null, 'room-state', roomId],
    enabled: asked,
    read: async () => {
      const path = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state`;
      const all = (await command('raw.request', { method: 'GET', path })) as StateEventJson[];
      return all.flatMap(({ type, state_key: stateKey, content }): ListedEvent[] =>
        typeof type === 'string' && type !== StateEvent.RoomMember
          ? [{ type, stateKey: String(stateKey ?? ''), content: (content ?? {}) as JsonValue }]
          : []
      );
    },
  });
  return (
    <Section title="State" note="Without its members.">
      {!asked && (
        <Row title="State events">
          <Act label="Show the state events" onClick={() => setAsked(true)}>
            Show
          </Act>
        </Row>
      )}
      {asked && !!state.error && (
        <Row before={<StateIcon good={false} />} title="Dirac could not read the state">
          <Act icon={Icons.Reload} onClick={() => state.refetch()}>
            Try again
          </Act>
        </Row>
      )}
      {asked && !state.data && !state.error && <Row title="Reading the state…" />}
      {state.data && (
        <EventList
          entries={set.since === state.data ? set.events.reduce(withEvent, state.data) : state.data}
          what="state"
          title="State Event"
          names={['type', 'stateKey']}
          maySave={can.stateEvent}
          onSave={async ({ type, stateKey = '', content }) => {
            await command('room.setState', { roomId, type, stateKey, content });
            const since = state.data;
            setSet((now) => ({
              since,
              events: withEvent(now.since === since ? now.events : [], { type, stateKey, content }),
            }));
            await state.refetch();
          }}
        />
      )}
    </Section>
  );
}

function RoomAccountData() {
  const { room } = useRoomHere();
  const { roomId } = room;
  const command = useCommand();
  const entries = useStreamItems('accountDataEvents', { roomId }, useAccount());
  return (
    <Section title="Your account data here">
      <EventList
        entries={entries}
        what="account data"
        title="Account Data"
        names={['type']}
        onSave={({ type, content }) => command('account.setData', { roomId, type, content })}
      />
    </Section>
  );
}

/** What few need: the ID, the version, and for developers what stands behind it all. */
export function AdvancedPage() {
  const { room, what, details } = useRoomHere();
  const [developer] = useSetting('developerTools');
  const goTo = useGoTo();
  const { predecessor, predecessorEventId } = details ?? {};
  const old = useRoomSummary(predecessor ?? '');
  return (
    <>
      <Section title={what === 'space' ? 'Space' : 'Room'}>
        <IdRow />
        <VersionRow />
        {(room.tombstoned || room.successor) && <Replaced successor={room.successor} />}
        {predecessor && (
          <Row
            title={`The ${what} before this one`}
            note={old ? old.name : 'You are not in it any more.'}
          >
            {old && (
              <Act onClick={() => goTo(predecessor, predecessorEventId)}>
                {`Open the old ${what}`}
              </Act>
            )}
          </Row>
        )}
      </Section>
      {developer && (
        <>
          <Section title="Developer tools">
            <SendEvent />
          </Section>
          <State />
          <RoomAccountData />
        </>
      )}
    </>
  );
}
