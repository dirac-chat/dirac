import React, { useMemo, useState } from 'react';
import { Box, Icon, Icons, Input, Text, toRem } from 'folds';
import type { JsonValue } from '../../../../backend/protocol.gen';
import { useCommand, useStreamItems } from '../../../../backend/hooks';
import { creatorsSupported, isUserId } from '../../../utils/matrix';
import { Act, Option, Pick } from '../controls';
import { useAllowedRead } from '../homeserver';
import { Question } from '../Question';
import { Problem, useAct } from '../useAct';
import { useRoomHere } from './room';
import { type Versions, versionsOf } from './versions';
import * as rows from '../rows.css';
import * as css from './room.css';

/** How many people the account writes with are named under what is typed. */
const SUGGESTED = 4;

/** Who stands above every role in the new room, whatever its permissions say. */
function Founders({ all, onChange }: { all: string[]; onChange: (all: string[]) => void }) {
  const { who } = useRoomHere();
  const rooms = useStreamItems('rooms', {}, who.account);
  const [typed, setTyped] = useState('');
  const [wrong, setWrong] = useState<string>();
  const known = useMemo(
    () => [...new Set(rooms.flatMap((room) => (room.isDirect ? room.directTargets : [])))].sort(),
    [rooms]
  );
  const query = typed.trim().toLowerCase();
  const suggested = query
    ? known
        .filter((id) => id.toLowerCase().includes(query) && !all.includes(id) && id !== who.account)
        .slice(0, SUGGESTED)
    : [];
  const add = (id: string) => {
    if (!isUserId(id)) {
      setWrong('A Matrix ID looks like @someone:example.org.');
      return;
    }
    if (id !== who.account && !all.includes(id)) onChange([...all, id]);
    setTyped('');
    setWrong(undefined);
  };
  return (
    <Box direction="Column" gap="200">
      <Text as="h3" size="L400">
        Founders
      </Text>
      <Text size="T200" priority="300">
        They can do everything in the new room, and nobody can take that from them. Only another
        upgrade changes who they are.
      </Text>
      <div className={rows.Words}>
        <span className={rows.Word} style={{ paddingRight: toRem(10) }}>
          <Text as="span" size="T300">
            {who.account}
          </Text>
        </span>
        {all.map((id) => (
          <span key={id} className={rows.Word}>
            <Text as="span" size="T300">
              {id}
            </Text>
            <button
              type="button"
              className={rows.WordRemove}
              aria-label={`Remove ${id}`}
              onClick={() => onChange(all.filter((one) => one !== id))}
            >
              <Icon src={Icons.Cross} size="50" />
            </button>
          </span>
        ))}
      </div>
      <form
        className={css.Address}
        onSubmit={(evt) => {
          evt.preventDefault();
          add(isUserId(typed.trim()) ? typed.trim() : suggested[0] ?? typed.trim());
        }}
      >
        <div className={css.Find}>
          <Input
            variant="Secondary"
            size="300"
            radii="400"
            placeholder="@someone:example.org"
            aria-label="Matrix ID of another founder"
            aria-invalid={!!wrong || undefined}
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
        <Act submit icon={Icons.Plus} label="Add a founder">
          Add
        </Act>
        {suggested.map((id) => (
          <Act key={id} label={`Add ${id}`} onClick={() => add(id)}>
            {id}
          </Act>
        ))}
        <Problem>{wrong}</Problem>
      </form>
    </Box>
  );
}

/** Asks into which version the room goes, and does it. */
export function Upgrade({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { room, who, what, details } = useRoomHere();
  const command = useCommand();
  const { allowed, asking, failed, ask } = useAllowedRead();
  const versions = versionsOf(allowed);
  const doing = useAct();
  const [chosen, setChosen] = useState<string>();
  const version = chosen ?? versions?.preferred;
  const [founders, setFounders] = useState<string[]>(() =>
    details?.version && creatorsSupported(details.version)
      ? details.creators.filter((id) => id !== who.account)
      : []
  );
  const now = details?.version ?? '1';
  const noteOf = (one: string, { unfinished, preferred }: Versions): string | undefined => {
    if (one === now) return `The version this ${what} has`;
    if (unfinished.includes(one)) return 'Not finished yet';
    return one === preferred ? 'What your homeserver prefers' : undefined;
  };
  const upgrade = () =>
    doing.run(async () => {
      if (version === undefined) return;
      const body: Record<string, JsonValue> = { new_version: version };
      if (creatorsSupported(version)) body.additional_creators = founders;
      const path = `/_matrix/client/v3/rooms/${encodeURIComponent(room.roomId)}/upgrade`;
      await command('raw.request', { method: 'POST', path, body });
      onDone();
    });
  return (
    <Question
      title={`Upgrade this ${what}?`}
      act="Upgrade"
      doing={doing}
      disabled={version === undefined}
      onAct={upgrade}
      onClose={onClose}
    >
      <Box direction="Column" gap="400">
        <Text size="T300">
          {`Nobody can write here any more, and everyone has to join the new ${what}. This cannot be undone.`}
        </Text>
        {versions && version !== undefined ? (
          <Box alignItems="Center" justifyContent="SpaceBetween" gap="300">
            <Text size="T300">Version of the new {what}</Text>
            <Pick
              label="Version"
              value={version}
              options={versions.all.map(
                (one): Option => ({ value: one, label: one, note: noteOf(one, versions) })
              )}
              onChange={setChosen}
            />
          </Box>
        ) : (
          <Box alignItems="Center" justifyContent="SpaceBetween" gap="300">
            <Text size="T300" role="status">
              {asking
                ? 'Asking your homeserver which versions it has.'
                : 'Your homeserver did not say which versions it has.'}
            </Text>
            {(asking || failed) && (
              <Act icon={Icons.Reload} busy={asking} onClick={ask}>
                Try again
              </Act>
            )}
          </Box>
        )}
        {version !== undefined && creatorsSupported(version) && (
          <Founders all={founders} onChange={setFounders} />
        )}
      </Box>
    </Question>
  );
}
