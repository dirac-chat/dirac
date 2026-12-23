import React, { useState } from 'react';
import { Icon, IconButton, Icons, Switch } from 'folds';
import { useAccount } from '../../../../backend/hooks';
import { Act } from '../controls';
import { useFollow } from '../links';
import { choosePictures } from '../packs/PackEditor';
import { PackFace } from '../packs/PackFace';
import { draftOf } from '../packs/draft';
import { useOwnPack } from '../packs/useOwnPack';
import { usePackEditing } from '../packs/usePackEditing';
import { RoomPackChoice, useRoomPackChoices } from '../packs/useRoomPackChoices';
import { Row, Section, Spot, StateIcon } from '../rows';
import { Problem } from '../useAct';
import * as css from '../packs/packs.css';

/** As many as a wide page holds in a row or two; the pack's page has them all. */
const SHOWN = 16;

function OwnPack() {
  const follow = useFollow();
  const account = useAccount();
  const { key, known, content, place } = useOwnPack();
  const editing = usePackEditing(key, content, place);
  const { pictures } = editing.draft;
  const staying = pictures.filter((one) => !one.removed);
  const openPack = () => follow({ page: 'ownPack', account }, 'ownPack');
  const add = async () => {
    if (await choosePictures(editing)) openPack();
  };
  let title = `${staying.length.toLocaleString()} emojis and stickers`;
  if (staying.length === 1) title = '1 emoji or sticker';
  if (staying.length === 0) title = 'None yet';
  return (
    <Section title="Your own" note="Yours in every room, on every device.">
      <Spot s="ownPack">
        {staying.length > 0 && (
          <div className={css.Strip}>
            {staying.slice(0, SHOWN).map(({ id, name, image }) => (
              <PackFace key={id} image={image} name={name} />
            ))}
          </div>
        )}
        <Row
          title={known ? title : 'Your pack'}
          note={editing.changed ? 'With changes that are not saved yet.' : undefined}
        >
          <Act icon={Icons.Plus} onClick={() => add().catch(() => undefined)}>
            Add pictures
          </Act>
          {(pictures.length > 0 || editing.changed || !!content.pack) && (
            <Act icon={Icons.Pencil} label="Edit your own pack" onClick={openPack}>
              Edit
            </Act>
          )}
        </Row>
      </Spot>
    </Section>
  );
}

function RoomPackRow({
  pack,
  onChoose,
}: {
  pack: RoomPackChoice;
  onChoose: (on: boolean) => void;
}) {
  const follow = useFollow();
  const account = useAccount();
  const [open, setOpen] = useState(false);
  const { content, room, on, problem, roomId, stateKey } = pack;
  const { meta, pictures } = draftOf(content ?? {});
  const face = typeof meta.avatar_url === 'string' && meta.avatar_url;
  const where = room?.name ?? 'a room you are not in';
  let title = typeof meta.display_name === 'string' ? meta.display_name.trim() : '';
  if (!title) title = room ? `A pack of ${room.name}` : 'A pack of another room';
  let note = `${pictures.length.toLocaleString()} in ${where}`;
  if (!content && room) {
    title = 'A pack that was deleted';
    note = `It was in ${room.name}.`;
  } else if (!content) note = 'You are not in its room any more.';
  return (
    <Row
      before={
        content ? (
          <PackFace image={face ? { url: face } : pictures[0]?.image} roomId={roomId} />
        ) : (
          <PackFace />
        )
      }
      title={title}
      note={note}
      under={
        (open || problem) && (
          <>
            <Problem>{problem}</Problem>
            {open && (
              <>
                <div className={css.Strip}>
                  {pictures.map(({ id, name, image }) => (
                    <PackFace key={id} image={image} name={name} roomId={roomId} />
                  ))}
                </div>
                <Act
                  onClick={() =>
                    follow({ room: roomId, page: 'emojis', pack: stateKey, account }, 'packs')
                  }
                >
                  {`Open it in ${where}`}
                </Act>
              </>
            )}
          </>
        )
      }
    >
      {content && (
        <IconButton
          size="300"
          radii="400"
          variant="Surface"
          fill="None"
          aria-label={`Pictures of ${title}`}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Icon src={open ? Icons.ChevronTop : Icons.ChevronBottom} size="100" />
        </IconButton>
      )}
      <Switch
        variant="Primary"
        aria-label={`Use ${title} everywhere`}
        value={on}
        onChange={onChoose}
      />
    </Row>
  );
}

function RoomPacks() {
  const { packs, read, choose } = useRoomPackChoices();
  const failed = !!read.error;
  return (
    <Section title="From your rooms" note="Packs you can use everywhere, not only in their room.">
      <Spot s="packs">
        {failed && (
          <Row
            before={<StateIcon good={false} />}
            title="Dirac could not read the packs of your rooms"
            note={read.data ? 'What shows is what it knew last.' : undefined}
          >
            <Act icon={Icons.Reload} onClick={() => read.refetch()}>
              Try again
            </Act>
          </Row>
        )}
        {packs.map((pack) => (
          <RoomPackRow key={pack.id} pack={pack} onChoose={(on) => choose(pack, on)} />
        ))}
        {packs.length === 0 && !failed && (
          <Row
            title={read.loading ? 'Looking through your rooms' : 'None'}
            note={read.loading ? undefined : 'None of your rooms and spaces has a pack.'}
          />
        )}
      </Spot>
    </Section>
  );
}

/** The account's own emojis and stickers, and the packs it takes along from its rooms. */
export function EmojisPage() {
  return (
    <>
      <OwnPack />
      <RoomPacks />
    </>
  );
}
