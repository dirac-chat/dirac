import React, { useMemo, useState } from 'react';
import { HexColorPicker } from 'react-colorful';
import { Icon, IconButton, Icons, RectCords, Text } from 'folds';
import { MemberPowerTag, StateEvent } from '../../../../../types/matrix/room';
import { EmojiBoard } from '../../../../components/emoji-board';
import { HexColorPickerPopOut } from '../../../../components/HexColorPickerPopOut';
import { PopOut } from '../../../../components/popout';
import { PowerIcon } from '../../../../components/power';
import { useTheme } from '../../../../hooks/useTheme';
import { useMediaUrl } from '../../../../hooks/useMediaClient';
import { getPowers, getUsedPowers } from '../../../../hooks/usePowerLevelTags';
import { powerTagIconSrc } from '../../../../utils/powerTagIcon';
import { Act, RoleDot, TextField } from '../../controls';
import { useEditable, EditableProvider } from '../../editable';
import { omit } from '../../omit';
import { Row, Section } from '../../rows';
import { SaveBar } from '../../SaveBar';
import { Problem, useAct } from '../../useAct';
import { usePictureUpload } from '../../usePictureUpload';
import type { Content } from '../access/addressList';
import { useDraft } from '../drafts';
import { RoleDraft, typedLevel, withRoles } from '../roleDraft';
import { highestHeld, roleTags } from '../roles';
import { useChangeState, useRoomHere, useWritten } from '../room';
import { readable, useRoles } from '../useRoles';
import * as fields from '../../packs/packs.css';
import * as css from '../room.css';
import { PicturesAsked } from '../../../../state/hooks/picturesHeld';

const TYPE = StateEvent.PowerLevelTags;
const NONE: Content = {};

/** The icon of a role, or a dot in its color. */
function RoleFace({ role }: { role: MemberPowerTag }) {
  const mediaUrl = useMediaUrl();
  const src = role.icon && powerTagIconSrc(mediaUrl, role.icon);
  const color = readable(role.color, useTheme().kind);
  return (
    <span className={css.RoleIcon}>
      {src ? (
        <PicturesAsked>
          <PowerIcon size="100" iconSrc={src} />
        </PicturesAsked>
      ) : (
        <RoleDot of={color ?? 'currentColor'} />
      )}
    </span>
  );
}

function IconField({
  role,
  of,
  onChange,
}: {
  role: MemberPowerTag;
  of: string;
  onChange: (key?: string) => void;
}) {
  const { room } = useRoomHere();
  const [cords, setCords] = useState<RectCords>();
  const upload = usePictureUpload(async (mxc) => onChange(mxc));
  const { step } = upload;
  const choose = (key: string) => {
    setCords(undefined);
    onChange(key);
  };
  return (
    <div className={css.Address}>
      {role.icon?.key && <RoleFace role={role} />}
      <PopOut
        position="Bottom"
        align="Start"
        anchor={cords}
        content={
          <EmojiBoard
            roomId={room.roomId}
            returnFocusOnDeactivate={false}
            allowTextCustomEmoji={false}
            onEmojiSelect={choose}
            onCustomEmojiSelect={choose}
            requestClose={() => setCords(undefined)}
          />
        }
      >
        <Act
          icon={Icons.Smile}
          label={`Choose an emoji for ${of}`}
          onClick={(evt) => setCords(evt.currentTarget.getBoundingClientRect())}
        >
          Emoji
        </Act>
      </PopOut>
      {step ? (
        <Act
          label={`Cancel the picture for ${of}`}
          busy={step === 'Saving…'}
          onClick={upload.cancel}
        >
          Cancel
        </Act>
      ) : (
        <Act
          icon={Icons.Photo}
          label={`Upload a picture for ${of}`}
          onClick={() => upload.choose().catch(() => undefined)}
        >
          Picture
        </Act>
      )}
      {role.icon?.key && !step && (
        <Act label={`Remove the icon of ${of}`} onClick={() => onChange(undefined)}>
          Remove
        </Act>
      )}
      {step && (
        <Text size="T200" priority="300" role="status">
          {step}
        </Text>
      )}
      <Problem>{upload.problem}</Problem>
    </div>
  );
}

function RoleFields({
  level,
  role,
  disabled,
  problem,
  onChange,
}: {
  level: number;
  role: MemberPowerTag;
  disabled: boolean;
  problem?: string;
  onChange: (role: MemberPowerTag) => void;
}) {
  const of = role.name.trim() || `level ${level}`;
  return (
    <div className={fields.Fields}>
      <Text as="span" size="T300" priority="300" aria-hidden>
        Name
      </Text>
      <TextField
        label={`Name of level ${level}`}
        value={role.name}
        placeholder="Bot"
        problem={problem}
        disabled={disabled}
        onChange={(name) => onChange({ ...role, name })}
      />
      <Text as="span" size="T300" priority="300" aria-hidden>
        Color
      </Text>
      <div className={css.Address}>
        <HexColorPickerPopOut
          picker={
            <HexColorPicker color={role.color} onChange={(color) => onChange({ ...role, color })} />
          }
          onRemove={role.color ? () => onChange({ ...role, color: undefined }) : undefined}
        >
          {(onOpen, opened) => (
            <Act label={`Color of ${of}`} opens={opened} dot={role.color} onClick={onOpen}>
              {role.color ?? 'Choose'}
            </Act>
          )}
        </HexColorPickerPopOut>
      </div>
      <Text as="span" size="T300" priority="300" aria-hidden>
        Icon
      </Text>
      <IconField
        role={role}
        of={of}
        onChange={(key) => onChange({ ...role, icon: key ? { key } : undefined })}
      />
    </div>
  );
}

function RoleRow({
  level,
  role,
  going,
  used,
  stored,
  busy,
  unnamed,
  onChange,
}: {
  level: number;
  role: MemberPowerTag;
  going: boolean;
  /** Something in the room goes by this level. */
  used: boolean;
  /** The room itself names it; Dirac names all others. */
  stored: boolean;
  busy: boolean;
  unnamed: boolean;
  /** Nothing for undoing what was changed of it. */
  onChange: (role: MemberPowerTag | null | undefined) => void;
}) {
  const editable = useEditable();
  const [open, setOpen] = useState(!role.name);
  const name = role.name.trim() || 'New role';
  let note = `Level ${level}`;
  if (going) note += ', marked for removal';
  else if (used) note += ', in use';
  return (
    <Row
      before={
        <span className={going ? fields.Going : undefined}>
          <RoleFace role={role} />
        </span>
      }
      title={name}
      note={note}
      under={
        open &&
        !going &&
        editable && (
          <RoleFields
            level={level}
            role={role}
            disabled={busy}
            problem={unnamed ? 'A role needs a name.' : undefined}
            onChange={onChange}
          />
        )
      }
    >
      {editable && going && (
        <Act label={`Keep ${name}`} disabled={busy} onClick={() => onChange(undefined)}>
          Undo
        </Act>
      )}
      {editable && !going && (
        <>
          <IconButton
            size="300"
            radii="400"
            variant="Surface"
            fill="None"
            aria-label={`Name, color and icon of ${name}`}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <Icon src={Icons.Pencil} size="100" filled={open} />
          </IconButton>
          {stored && !used && (
            <IconButton
              size="300"
              radii="400"
              variant="Surface"
              fill="None"
              aria-label={`Delete ${name}`}
              disabled={busy}
              onClick={() => onChange(null)}
            >
              <Icon src={Icons.Delete} size="100" />
            </IconButton>
          )}
        </>
      )}
    </Row>
  );
}

function NewRole({
  taken,
  highest,
  onAdd,
}: {
  taken: number[];
  highest: number;
  onAdd: (level: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [wrong, setWrong] = useState<string>();
  const close = () => {
    setOpen(false);
    setTyped('');
    setWrong(undefined);
  };
  return (
    <Row
      title="New role"
      under={
        open && (
          <form
            className={css.Address}
            onSubmit={(evt) => {
              evt.preventDefault();
              const next = typedLevel(typed, taken, highest);
              if ('problem' in next) {
                setWrong(next.problem);
                return;
              }
              onAdd(next.level);
              close();
            }}
          >
            <TextField
              label="Level of the new role"
              value={typed}
              placeholder="75"
              problem={wrong}
              onChange={(next) => {
                setTyped(next);
                setWrong(undefined);
              }}
            />
            <Act onClick={close}>Cancel</Act>
            <Act submit tone="Primary">
              Add
            </Act>
          </form>
        )
      }
    >
      {!open && (
        <Act icon={Icons.Plus} label="Add a role" onClick={() => setOpen(true)}>
          Add
        </Act>
      )}
    </Row>
  );
}

/** What the room calls its levels, with their colors and icons. */
export function RolesPage() {
  const { room, who, can, levels, founders } = useRoomHere();
  const { content } = useRoles();
  const [stored, setWritten] = useWritten(content ?? NONE);
  const tags = useMemo(() => roleTags(stored, levels), [stored, levels]);
  const [draft, setDraft] = useDraft<RoleDraft>(
    JSON.stringify(['roles', who.account, room.roomId])
  );
  const change = useChangeState();
  const saving = useAct();
  const used = useMemo(() => getUsedPowers(levels), [levels]);
  // A level above everyone's stands for the founders; it is no role unless it is named.
  const named = getPowers(tags).filter(
    (level) => founders.size === 0 || level <= highestHeld(levels) || stored[level] !== undefined
  );
  const all = [...new Set([...named, ...Object.keys(draft ?? {}).map(Number)])].sort(
    (a, b) => b - a
  );
  const set = (level: number, role: MemberPowerTag | null | undefined) => {
    saving.clear();
    const others = omit(draft ?? {}, String(level));
    const next = role === undefined ? others : { ...others, [level]: role };
    setDraft(Object.keys(next).length > 0 ? next : undefined);
  };
  const isUnnamed = (level: number) => {
    const role = draft?.[level];
    return !!role && !role.name.trim();
  };
  const unnamed = all.some(isUnnamed);
  const highest = founders.size > 0 ? Number.MAX_SAFE_INTEGER : Math.max(100, ...used);
  const save = () =>
    saving.run(async () => {
      if (!draft) return;
      let written = stored;
      await change(TYPE, (now) => {
        written = withRoles(now, draft);
        return written;
      });
      setWritten(written);
      setDraft(undefined);
    });
  return (
    <EditableProvider value={can.stateEvent(TYPE)}>
      <Section title="Roles">
        {all.map((level) => {
          const changed = draft?.[level];
          return (
            <RoleRow
              key={level}
              level={level}
              role={changed ?? tags[level] ?? { name: '' }}
              going={changed === null}
              used={used.has(level)}
              stored={stored[level] !== undefined || (!!changed && !tags[level])}
              busy={saving.busy}
              unnamed={isUnnamed(level)}
              onChange={(role) =>
                // A new one that goes again was never there.
                set(level, role === null && !tags[level] ? undefined : role)
              }
            />
          );
        })}
        {can.stateEvent(TYPE) && (
          <NewRole
            taken={all.filter((level) => draft?.[level] !== null)}
            highest={highest}
            onAdd={(level) => set(level, { name: '' })}
          />
        )}
      </Section>
      {draft && can.stateEvent(TYPE) && (
        <SaveBar
          saving={saving}
          held={unnamed ? 'A role needs a name first.' : undefined}
          onSave={save}
          onDiscard={() => {
            saving.clear();
            setDraft(undefined);
          }}
        />
      )}
    </EditableProvider>
  );
}
