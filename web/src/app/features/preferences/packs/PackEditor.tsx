import React, { ReactNode, useState } from 'react';
import { Icon, IconButton, Icons, Text } from 'folds';
import type { PackContent } from '../../../plugins/custom-emoji/types';
import { selectFile } from '../../../utils/dom';
import { Act, Option, Pick, Segments, TextField } from '../controls';
import { useEditable } from '../editable';
import { PictureRow } from '../PictureRow';
import { Question } from '../Question';
import { Row, Section } from '../rows';
import { SaveBar } from '../SaveBar';
import { Problem, useAct } from '../useAct';
import { Kind, Picture, kindOf, nameOfPicture, nameProblem, usageOf, withRemoved } from './draft';
import { PackFace } from './PackFace';
import { PackEditing, PackPlace, Upload, usePackEditing } from './usePackEditing';
import * as css from './packs.css';

export const KINDS: Option<Kind>[] = [
  { value: 'both', label: 'Both' },
  { value: 'emoji', label: 'Emojis' },
  { value: 'sticker', label: 'Stickers' },
];
const KIND_WORDS: Record<Kind, string> = {
  both: 'Emoji and sticker',
  emoji: 'Emoji',
  sticker: 'Sticker',
};

export const pictures = (count: number): string =>
  `${count.toLocaleString()} ${count === 1 ? 'picture' : 'pictures'}`;

/** Lets the user choose pictures and starts bringing them into the pack. */
export const choosePictures = async (editing: Pick<PackEditing, 'upload'>): Promise<boolean> => {
  const files = await selectFile('image/*', true);
  files?.forEach(editing.upload);
  return !!files?.length;
};

function UploadRow({ upload }: { upload: Upload }) {
  return (
    <Row
      before={<PackFace />}
      title={upload.name}
      note={
        !upload.problem && (
          <Text as="span" size="T200" role="status">
            {upload.step}
          </Text>
        )
      }
      under={upload.problem && <Problem>{upload.problem}</Problem>}
    >
      {upload.problem && (
        <Act icon={Icons.Reload} label={`Try ${upload.name} again`} onClick={upload.retry}>
          Try again
        </Act>
      )}
      <Act label={`Cancel ${upload.name}`} onClick={upload.cancel}>
        Cancel
      </Act>
    </Row>
  );
}

function PictureFields({
  picture,
  problem,
  editing,
}: {
  picture: Picture;
  problem?: string;
  editing: PackEditing;
}) {
  const { id, name, image } = picture;
  const { changePicture, saving, shrinking } = editing;
  const kinds: Option<Kind | 'pack'>[] = [{ value: 'pack', label: 'Like the pack' }, ...KINDS];
  return (
    <div className={css.Fields}>
      <Text as="span" size="T300" priority="300" aria-hidden>
        Name
      </Text>
      <TextField
        label={`Name of ${name}`}
        value={name}
        problem={problem}
        disabled={saving.busy}
        onChange={(typed) => changePicture(id, (now) => ({ ...now, name: nameOfPicture(typed) }))}
      />
      <Text as="span" size="T300" priority="300" aria-hidden>
        Description
      </Text>
      <TextField
        label={`Description of ${name}`}
        value={typeof image.body === 'string' ? image.body : ''}
        placeholder={name}
        disabled={saving.busy}
        onChange={(body) => changePicture(id, (now) => ({ ...now, image: { ...now.image, body } }))}
      />
      <Text as="span" size="T300" priority="300" aria-hidden>
        Used as
      </Text>
      <div>
        <Pick
          label={`${name} is used as`}
          value={kindOf(image.usage) ?? 'pack'}
          options={kinds}
          disabled={saving.busy}
          onChange={(kind) =>
            changePicture(id, (now) => ({
              ...now,
              image: { ...now.image, usage: kind === 'pack' ? undefined : usageOf(kind) },
            }))
          }
        />
      </div>
      <span />
      <div>
        <Act disabled={shrinking || saving.busy} onClick={() => editing.shrink([picture])}>
          Make it smaller
        </Act>
      </div>
    </div>
  );
}

function PictureOfPack({
  picture,
  editing,
  roomId,
}: {
  picture: Picture;
  editing: PackEditing;
  roomId?: string;
}) {
  const editable = useEditable();
  const [open, setOpen] = useState(false);
  const { id, name, image, removed, outcome } = picture;
  const { draft, change, saving } = editing;
  const problem = nameProblem(draft, picture);
  const kind = kindOf(image.usage);
  const body = typeof image.body === 'string' ? image.body : undefined;
  const note = removed
    ? 'Goes when you save.'
    : [kind && KIND_WORDS[kind], body, outcome].filter(Boolean).join(' · ');
  return (
    <Row
      before={
        <span className={removed ? css.Going : undefined}>
          <PackFace image={image} roomId={roomId} />
        </span>
      }
      title={`:${name}:`}
      note={note || undefined}
      under={
        !removed &&
        editable &&
        (open || problem) && (
          <PictureFields picture={picture} problem={problem} editing={editing} />
        )
      }
    >
      {editable && removed && (
        <Act
          label={`Keep ${name}`}
          disabled={saving.busy}
          onClick={() => change((now) => withRemoved(now, id, false))}
        >
          Undo
        </Act>
      )}
      {editable && !removed && (
        <>
          <IconButton
            size="300"
            radii="400"
            variant="Surface"
            fill="None"
            aria-label={`Name and details of ${name}`}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <Icon src={Icons.Pencil} size="100" filled={open} />
          </IconButton>
          <IconButton
            size="300"
            radii="400"
            variant="Surface"
            fill="None"
            aria-label={`Take ${name} out`}
            disabled={saving.busy}
            onClick={() => change((now) => withRemoved(now, id, true))}
          >
            <Icon src={Icons.Delete} size="100" />
          </IconButton>
        </>
      )}
    </Row>
  );
}

function AboutPack({
  editing,
  named,
  note,
}: {
  editing: PackEditing;
  named: boolean;
  note?: ReactNode;
}) {
  const { draft, change, saving } = editing;
  const { meta } = draft;
  const set = (fields: typeof meta) =>
    change((now) => ({ ...now, meta: { ...now.meta, ...fields } }));
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const name = text(meta.display_name);
  const face = text(meta.avatar_url);
  const first = draft.pictures.find((one) => !one.removed);
  const missing = named && !name.trim() ? 'A pack needs a name.' : undefined;
  return (
    <Section title="Pack" note={note}>
      <PictureRow
        title="Picture"
        of={name || 'the pack'}
        note={face || !first ? undefined : 'Its first one, until you choose another.'}
        face={<PackFace image={face ? { url: face } : first?.image} size={64} />}
        has={!!face}
        save={async (url) => set({ avatar_url: url })}
      />
      <Row title="Name" below>
        <TextField
          label="Name of the pack"
          value={name}
          problem={missing}
          disabled={saving.busy}
          onChange={(typed) => set({ display_name: typed })}
        />
      </Row>
      <Row title="Credits" note="Who made the pictures, or where they are from." below>
        <TextField
          label="Credits"
          value={text(meta.attribution)}
          placeholder="None"
          disabled={saving.busy}
          onChange={(attribution) => set({ attribution })}
        />
      </Row>
      <Row title="Used as" note="A picture can be set apart from the rest." below>
        <Segments
          label="The pack is used as"
          value={kindOf(meta.usage) ?? 'both'}
          options={KINDS}
          onChange={(kind) => set({ usage: usageOf(kind) })}
        />
      </Row>
    </Section>
  );
}

/**
 * Everything of a pack, wherever it is kept. What is changed waits for Save,
 * and is there again after leaving the page.
 */
export function PackEditor({
  packKey,
  content,
  place,
  roomId,
  /** Whether it has to have a name, as others see it in a list. */
  named = false,
  note,
  deleting,
}: {
  packKey: string;
  content: PackContent;
  place: PackPlace;
  roomId?: string;
  named?: boolean;
  note?: ReactNode;
  /** How the whole pack goes. */
  deleting: {
    title: string;
    note: string;
    act: string;
    question: string;
    run: () => Promise<unknown>;
  };
}) {
  const editable = useEditable();
  const editing = usePackEditing(packKey, content, place);
  const { draft, uploads, saving } = editing;
  const [asking, setAsking] = useState(false);
  const going = useAct();
  const staying = draft.pictures.filter((one) => !one.removed);
  const unnamed = named && editing.changed && !String(draft.meta.display_name ?? '').trim();
  return (
    <>
      <AboutPack editing={editing} named={named} note={note} />
      <Section title="Pictures" note={pictures(staying.length)}>
        {editable && (
          <Row
            title={draft.pictures.length === 0 ? 'No pictures yet' : 'Add pictures'}
            note={
              editing.shrunk ? (
                <Text as="span" size="T200" role="status">
                  {editing.shrunk}
                </Text>
              ) : (
                'Dirac makes them smaller where nothing is lost by it.'
              )
            }
          >
            {editing.shrinking && <Act onClick={editing.stopShrinking}>Stop</Act>}
            {staying.length > 0 && !editing.shrinking && (
              <Act
                label="Make all pictures smaller"
                disabled={saving.busy}
                onClick={() => editing.shrink(staying)}
              >
                Make smaller
              </Act>
            )}
            <Act
              icon={Icons.Plus}
              label="Add pictures"
              disabled={saving.busy}
              onClick={() => choosePictures(editing).catch(() => undefined)}
            >
              Add
            </Act>
          </Row>
        )}
        {uploads.map((upload) => (
          <UploadRow key={upload.id} upload={upload} />
        ))}
        {draft.pictures.map((picture) => (
          <PictureOfPack key={picture.id} picture={picture} editing={editing} roomId={roomId} />
        ))}
      </Section>
      {editable && staying.length + Object.keys(content.pack ?? {}).length > 0 && (
        <Section title={deleting.title}>
          <Row title={deleting.act} note={deleting.note}>
            <Act tone="Critical" onClick={() => setAsking(true)}>
              {`${deleting.act}…`}
            </Act>
          </Row>
        </Section>
      )}
      {editable && editing.changed && (
        <SaveBar
          saving={saving}
          held={editing.held ?? (unnamed ? 'The pack needs a name first.' : undefined)}
          onSave={editing.save}
          onDiscard={editing.discard}
        />
      )}
      {asking && (
        <Question
          title={`${deleting.act}?`}
          act={deleting.act}
          doing={going}
          onAct={() =>
            going.run(async () => {
              await deleting.run();
              editing.discard();
              setAsking(false);
            })
          }
          onClose={() => setAsking(false)}
        >
          {deleting.question} Messages sent before keep their pictures.
        </Question>
      )}
    </>
  );
}
