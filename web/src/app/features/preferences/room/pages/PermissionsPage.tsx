import React, { useMemo, useState } from 'react';
import { Icons } from 'folds';
import { StateEvent } from '../../../../../types/matrix/room';
import { useMembers } from '../../../../hooks/useMembers';
import { IPowerLevels, firstLevels, readPowerLevel } from '../../../../hooks/usePowerLevels';
import { namedCreators } from '../../../../hooks/useRoomDetails';
import { Act, Option, Pick, PlainValue, RoleDot } from '../../controls';
import { EditableProvider } from '../../editable';
import { useFollow } from '../../links';
import { omit } from '../../omit';
import { Question } from '../../Question';
import { Row, Section } from '../../rows';
import { SaveBar } from '../../SaveBar';
import { useAct } from '../../useAct';
import type { Content } from '../access/addressList';
import { useDraft } from '../drafts';
import {
  Chosen,
  Permission,
  ROOM_PERMISSIONS,
  SPACE_PERMISSIONS,
  levelsNow,
  locksOut,
  withChosen,
} from '../permissions';
import { useChangeState, useRoomHere, useWritten } from '../room';
import { useRoles } from '../useRoles';

const TYPE = StateEvent.RoomPowerLevels;

const people = (count: number): string =>
  count === 1 ? '1 person' : `${count.toLocaleString()} people`;

function Roles() {
  const { room, who, can, founders, levels } = useRoomHere();
  const members = useMembers(room.roomId);
  const { role } = useRoles();
  const follow = useFollow();
  const usual = readPowerLevel.user(levels, undefined);
  // By role, the highest first; whoever has none is everyone else.
  const counts = useMemo(() => {
    const all = new Map<string, { color?: string; level: number; count: number }>();
    members.forEach(({ userId, membership, powerLevel }) => {
      if (membership !== 'joined') return;
      const level = founders.has(userId) ? Infinity : powerLevel ?? Infinity;
      if (level === usual) return;
      const { name, color } = role(level);
      const now = all.get(name);
      if (now) now.count += 1;
      else all.set(name, { color, level, count: 1 });
    });
    return [...all].sort(([, a], [, b]) => b.level - a.level);
  }, [members, founders, role, usual]);
  const others = room.joinedCount - counts.reduce((sum, [, { count }]) => sum + count, 0);
  const everyone = role(usual);
  return (
    <Section title="Roles" note="Each role includes the permissions of all lower roles.">
      {counts.map(([name, { color, count }]) => (
        <Row key={name} before={<RoleDot of={color} />} title={name}>
          <PlainValue>{people(count)}</PlainValue>
        </Row>
      ))}
      <Row before={<RoleDot of={everyone.color} />} title="Everyone else">
        <PlainValue>{people(Math.max(0, others))}</PlainValue>
      </Row>
      {can.stateEvent(StateEvent.PowerLevelTags) && (
        <Row title="Names, colors and new roles">
          <Act
            icon={Icons.Pencil}
            onClick={() => follow({ room: room.roomId, page: 'roles', account: who.account })}
          >
            Edit roles
          </Act>
        </Row>
      )}
    </Section>
  );
}

function PermissionRow({
  permission,
  levels,
  chosen,
  onChoose,
}: {
  permission: Permission;
  levels: IPowerLevels;
  chosen?: number;
  onChoose: (level: number | undefined) => void;
}) {
  const { can } = useRoomHere();
  const { role, own, offered } = useRoles();
  const { name, note } = permission;
  const now = levelsNow(levels, permission);
  const [highest] = now.slice(-1);
  const one = now.length === 1 ? now[0] : undefined;
  const shown = chosen ?? one;
  const nameOf = (level: number) => role(level).name;
  // Nobody gives what they do not have themselves.
  const options = [...new Set([...offered.filter((level) => level <= own), ...now])]
    .sort((a, b) => b - a)
    .map(
      (level): Option => ({ value: String(level), label: nameOf(level), dot: role(level).color })
    );
  const before = `Was ${now.map(nameOf).join(' and ')}.`;
  return (
    <EditableProvider value={can.stateEvent(TYPE) && highest <= own}>
      <Row title={name} note={chosen === undefined ? note : before}>
        <Pick
          label={name}
          value={shown === undefined ? '' : String(shown)}
          shown={shown === undefined ? now.map(nameOf).join(', ') : undefined}
          options={options}
          onChange={(next) => onChoose(Number(next) === one ? undefined : Number(next))}
        />
      </Row>
    </EditableProvider>
  );
}

/** From which role on people may do what; chosen ones wait to be applied together. */
export function PermissionsPage() {
  const { room, who, what, founders, details, levels: told } = useRoomHere();
  const [levels, setWritten] = useWritten(told);
  const [chosen, setChosen] = useDraft<Chosen>(
    JSON.stringify(['permissions', who.account, room.roomId])
  );
  const change = useChangeState();
  const saving = useAct();
  const [asking, setAsking] = useState(false);
  const groups = what === 'space' ? SPACE_PERMISSIONS : ROOM_PERMISSIONS;
  const all = groups.flatMap(({ permissions }) => permissions);

  const choose = (id: string, level: number | undefined) => {
    saving.clear();
    const others = omit(chosen ?? {}, id);
    const next = level === undefined ? others : { ...others, [id]: level };
    setChosen(Object.keys(next).length > 0 ? next : undefined);
  };
  const apply = () =>
    saving.run(async () => {
      if (!chosen) return;
      let written: IPowerLevels = {};
      await change(
        TYPE,
        (now) => {
          written = withChosen(now as IPowerLevels, all, chosen);
          return written as Content;
        },
        { none: firstLevels(namedCreators(details)) as Content }
      );
      setWritten(written);
      setChosen(undefined);
      setAsking(false);
    });
  const start = () => {
    const founder = founders.has(who.account);
    if (chosen && locksOut(withChosen(levels, all, chosen), who.account, founder)) setAsking(true);
    else apply();
  };
  return (
    <>
      <Roles />
      {groups.map(({ title, permissions }) => (
        <Section key={title} title={title}>
          {permissions.map((permission) => (
            <PermissionRow
              key={permission.id}
              permission={permission}
              levels={levels}
              chosen={chosen?.[permission.id]}
              onChoose={(level) => choose(permission.id, level)}
            />
          ))}
        </Section>
      ))}
      {chosen && (
        <SaveBar
          words="Not applied yet"
          save="Apply"
          saving={saving}
          onSave={start}
          onDiscard={() => {
            saving.clear();
            setChosen(undefined);
          }}
        />
      )}
      {asking && (
        <Question
          title="Give up edit access?"
          act="Apply anyway"
          doing={saving}
          onAct={apply}
          onClose={() => setAsking(false)}
        >
          You won’t be able to change permissions. Only someone with a higher role can give you that
          access back.
        </Question>
      )}
    </>
  );
}
