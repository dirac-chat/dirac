import React, { useMemo, useRef, useState } from 'react';
import { Icons } from 'folds';
import type { JsonValue } from '../../../../../backend/protocol.gen';
import {
  useAccount,
  useCommand,
  useStreamItems,
  useStreamStatus,
} from '../../../../../backend/hooks';
import { StateEvent } from '../../../../../types/matrix/room';
import { usePackClient } from '../../../../hooks/usePackClient';
import { PackAddress } from '../../../../plugins/custom-emoji/PackAddress';
import { deleteRoomPack } from '../../../../plugins/custom-emoji/managePack';
import type { PackContent } from '../../../../plugins/custom-emoji/types';
import { Act, TextField } from '../../controls';
import { EditableProvider } from '../../editable';
import { useFollow } from '../../links';
import { PackEditor } from '../../packs/PackEditor';
import { PackFace } from '../../packs/PackFace';
import { draftOf } from '../../packs/draft';
import { PackPlace, packKey, useUnsavedPacks } from '../../packs/usePackEditing';
import { Row, Section } from '../../rows';
import { useAct } from '../../useAct';
import { useSettingsAddress } from '../../useSettingsPlace';
import { RoomPack, newPackKey, packsOf } from '../packs';
import { useReadState, useRoomHere } from '../room';
import * as packCss from '../../packs/packs.css';
import * as css from '../room.css';

const TYPE = StateEvent.PoniesRoomEmotes;
const NO_KEYS: string[] = [];

/** As many of a pack as a row or two holds; its own page has them all. */
const SHOWN = 16;

const useRoomPacks = () => {
  const { room, can } = useRoomHere();
  const { roomId } = room;
  const account = useAccount();
  const events = useStreamItems('roomState', { roomId, type: TYPE }, account);
  const known = useStreamStatus('roomState', { roomId, type: TYPE }, account) !== 'loading';
  return {
    packs: useMemo(() => packsOf(events), [events]),
    used: useMemo(() => events.map(({ stateKey }) => stateKey), [events]),
    known,
    may: can.stateEvent(TYPE),
  };
};

/** Opens a pack of the room, with the way back to this list. */
const useOpenPack = () => {
  const { room, who } = useRoomHere();
  const follow = useFollow();
  return (stateKey: string) =>
    follow({ room: room.roomId, page: 'emojis', account: who.account, pack: stateKey });
};

function PackOfRoom({ pack, may }: { pack: RoomPack; may: boolean }) {
  const { room, who, what } = useRoomHere();
  const { roomId } = room;
  const openPack = useOpenPack();
  const unsaved = useUnsavedPacks()(packKey(who.account, roomId, pack.stateKey));
  const { pictures, meta } = useMemo(() => draftOf(pack.content), [pack.content]);
  const name = pack.name || `A pack of this ${what}`;
  const count = pictures.length;
  return (
    <Section
      title={name}
      note={typeof meta.attribution === 'string' ? meta.attribution : undefined}
    >
      {count > 0 && (
        <div className={packCss.Strip}>
          {pictures.slice(0, SHOWN).map(({ id, name: called, image }) => (
            <PackFace key={id} image={image} name={called} roomId={roomId} />
          ))}
        </div>
      )}
      <Row
        title={count === 1 ? '1 emoji or sticker' : `${count.toLocaleString()} emojis and stickers`}
        note={unsaved ? 'With changes that are not saved yet.' : undefined}
      >
        <Act
          icon={may ? Icons.Pencil : undefined}
          label={may ? `Edit ${name}` : `Look at ${name}`}
          onClick={() => openPack(pack.stateKey)}
        >
          {may ? 'Edit' : 'Look'}
        </Act>
      </Row>
    </Section>
  );
}

function NewPack({ used }: { used: string[] }) {
  const { room } = useRoomHere();
  const command = useCommand();
  const read = useReadState();
  const openPack = useOpenPack();
  const adding = useAct();
  const [typed, setTyped] = useState('');
  const [asked, setAsked] = useState(false);
  const name = typed.trim();
  const add = async () => {
    setAsked(true);
    if (!name) return;
    const content: JsonValue = { pack: { display_name: name } };
    const { roomId } = room;
    let stateKey = newPackKey(name, used);
    const made = await adding.run(async () => {
      // One that this page has not heard of would be written over, pictures and all.
      const taken = [...used];
      // One that was deleted keeps its key: people may still have it everywhere.
      // eslint-disable-next-line no-await-in-loop
      while ((await read(roomId, TYPE, stateKey)) !== undefined) {
        taken.push(stateKey);
        stateKey = newPackKey(name, taken);
      }
      await command('room.setState', { roomId, type: TYPE, stateKey, content });
    });
    if (made) openPack(stateKey);
  };
  return (
    <Section title="New pack">
      <form
        className={css.Address}
        onSubmit={(evt) => {
          evt.preventDefault();
          add();
        }}
      >
        <TextField
          label="Name of the new pack"
          value={typed}
          placeholder="Name"
          problem={asked && !name ? 'A pack needs a name.' : adding.problem}
          disabled={adding.busy}
          onChange={(next) => {
            setTyped(next);
            adding.clear();
          }}
        />
        <Act submit icon={Icons.Plus} busy={adding.busy}>
          Create
        </Act>
      </form>
    </Section>
  );
}

/** One pack of the room, to change it, or to look at it without the right to. */
function OnePack({ stateKey }: { stateKey: string }) {
  const { room, who, can, what } = useRoomHere();
  const { roomId } = room;
  const { packs, used, known, may } = useRoomPacks();
  const client = usePackClient();
  const command = useCommand();
  const read = useReadState();
  const pack = packs.find((one) => one.stateKey === stateKey);
  // A pack just made is on its way: what its page holds is as good as empty.
  const latest = useRef({ can, pack });
  latest.current = { can, pack };
  const place = useMemo<PackPlace>(
    () => ({
      read: () => read(roomId, TYPE, stateKey) as Promise<PackContent | undefined>,
      write: async (content) => {
        if (!latest.current.can.stateEvent(TYPE)) {
          throw new Error(`You may not change the packs of this ${what} any more.`);
        }
        await command('room.setState', {
          roomId,
          type: TYPE,
          stateKey,
          content: content as JsonValue,
        });
      },
    }),
    [read, command, roomId, stateKey, what]
  );
  if (!known) return null;
  if (!pack) {
    const gone = used.includes(stateKey);
    return (
      <Section title="Pack">
        <Row
          title={gone ? 'This pack was deleted' : 'This pack is not here'}
          note={gone ? undefined : 'If it was made just now, it shows in a moment.'}
        />
      </Section>
    );
  }
  return (
    <EditableProvider value={may}>
      <PackEditor
        packKey={packKey(who.account, roomId, stateKey)}
        content={pack.content}
        place={place}
        roomId={roomId}
        named
        deleting={{
          title: 'Deleting',
          act: 'Delete the pack',
          question: 'It goes for everyone, also in other rooms.',
          run: () =>
            deleteRoomPack(client, new PackAddress(roomId, stateKey), pack.content, () =>
              latest.current.can.stateEvent(TYPE)
            ),
        }}
      />
    </EditableProvider>
  );
}

/** The packs of a room or a space, or one of them. */
export function RoomEmojisPage() {
  const { pack: open } = useSettingsAddress() ?? {};
  const { packs, used, known, may } = useRoomPacks();
  if (open !== undefined) return <OnePack key={open} stateKey={open} />;
  return (
    <>
      {packs.map((pack) => (
        <PackOfRoom key={pack.stateKey} pack={pack} may={may} />
      ))}
      {known && packs.length === 0 && (
        <Section title="Packs">
          <Row title="None yet" />
        </Section>
      )}
      {may && <NewPack used={known ? used : NO_KEYS} />}
    </>
  );
}
