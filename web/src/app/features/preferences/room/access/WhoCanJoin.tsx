import React from 'react';
import { Icons } from 'folds';
import { useStreamItems } from '../../../../../backend/hooks';
import { StateEvent } from '../../../../../types/matrix/room';
import { useRoomDirectoryVisibility } from '../../../../hooks/useRoomDirectoryVisibility';
import { getMxIdServer } from '../../../../utils/matrix';
import { Act, Option, Pick } from '../../controls';
import { EditableProvider } from '../../editable';
import { Row, Section, Toggle } from '../../rows';
import { Problem, useAct } from '../../useAct';
import {
  useChangeState,
  useChosenValue,
  useReadState,
  useRoomHere,
  useStateContent,
} from '../room';
import { useParentSpaces } from '../useParentSpaces';
import {
  JoinRule,
  allowedRooms,
  followsSpaces,
  joinRuleOf,
  spacesListing,
  takesRule,
  withRule,
} from './rules';
import { nameInWords } from '../../../../utils/nameInWords';

/** One this version does not know can be shown and replaced, not chosen. */
type Rule = JoinRule | 'unsupported';
const RULES: JoinRule[] = ['invite', 'restricted', 'knock_restricted', 'knock', 'public'];

/** "A", "A and B" or "A and 2 more". */
const inWords = (names: string[]): string => {
  const [first, ...others] = names.map(nameInWords);
  if (others.length === 0) return first;
  return others.length === 1 ? `${first} and ${others[0]}` : `${first} and ${others.length} more`;
};

/** Reads and changes by whom the room can be joined. */
const useJoinRule = () => {
  const { room, who, what, details } = useRoomHere();
  const content = useStateContent(StateEvent.RoomJoinRules);
  const parents = useParentSpaces();
  const rooms = useStreamItems('rooms', {}, who.account);
  const read = useReadState();
  const change = useChangeState();
  const rule: Rule | undefined = content && (joinRuleOf(content) ?? 'unsupported');
  const allowed = allowedRooms(content);
  const following = rule !== undefined && rule !== 'unsupported' && followsSpaces(rule);

  /** The spaces among these that list the room, by what the homeserver says now. */
  const listing = async (spaces: string[]): Promise<string[]> => {
    const found = await spacesListing(spaces, (space) =>
      read(space, StateEvent.SpaceChild, room.roomId)
    );
    if (found.length === 0) {
      throw new Error(`No eligible space lists this ${what}. Access settings haven’t changed.`);
    }
    return found;
  };
  const write = async (next: JoinRule, more = false) => {
    // The names it lets in are those the choice was offered with.
    const spaces =
      followsSpaces(next) && (!following || more)
        ? await listing(parents.map(({ roomId }) => roomId))
        : [];
    await change(StateEvent.RoomJoinRules, (now) => withRule(now, next, spaces));
  };

  const nameOf = (id: string) => rooms.find((one) => one.roomId === id)?.name;
  const names = following
    ? allowed.map((id) => nameOf(id) ?? 'a space you are not in')
    : parents.map(({ name }) => name);
  const members = names.length > 0 ? `Members of ${inWords(names)}` : 'Members of its spaces';
  const words: Record<JoinRule, Omit<Option, 'value'>> = {
    invite: { label: 'Invited people' },
    restricted: { label: members },
    knock_restricted: {
      label: 'With approval or space membership',
      note: `${members} can join directly. Others can ask to join.`,
    },
    knock: { label: 'Anyone can ask to join', note: 'Requests need approval.' },
    public: { label: 'Anyone' },
  };
  const options = RULES.filter(
    (one) =>
      one === rule ||
      (takesRule(details?.version, one) && (!followsSpaces(one) || following || parents.length > 0))
  ).map((value): Option<JoinRule> => ({ value, ...words[value] }));
  const missing = following ? parents.filter(({ roomId }) => !allowed.includes(roomId)) : [];
  return { rule, options, names, missing, write };
};

function RuleRow({ known }: { known: ReturnType<typeof useJoinRule> }) {
  const { can, what } = useRoomHere();
  const { rule, options, names, missing, write } = known;
  const chosen = useChosenValue(rule, async (next) => {
    if (next && next !== 'unsupported') await write(next);
  });
  const adding = useAct();
  const may = can.stateEvent(StateEvent.RoomJoinRules);
  const problem = chosen.problem ?? adding.problem;
  const { value } = chosen;
  const long = !!value && value !== 'unsupported' && followsSpaces(value) && names.length > 2;
  const all = `Members of ${names.map(nameInWords).join(', ')}`;
  let note = long ? `${all} can join.` : undefined;
  // Its label names no space, so the row does.
  if (value === 'knock_restricted') {
    note = long
      ? `${all} can join directly. Others can ask to join.`
      : options.find((option) => option.value === value)?.note;
  }
  return (
    <EditableProvider value={may}>
      <Row
        title={what === 'space' ? 'Space access' : 'Room access'}
        note={note}
        under={problem && <Problem>{problem}</Problem>}
        below
      >
        {value && (
          <Pick
            label="Who can join"
            value={value}
            shown={value === 'unsupported' ? 'Unsupported access rule' : undefined}
            options={options as Option<typeof value>[]}
            disabled={chosen.busy || adding.busy}
            onChange={(next) => next !== value && chosen.choose(next)}
          />
        )}
      </Row>
      {may && missing.length > 0 && !chosen.busy && value === rule && (
        <Row title={`Members of ${inWords(missing.map(({ name }) => name))} need an invite`}>
          <Act busy={adding.busy} onClick={() => adding.run(() => write(rule as JoinRule, true))}>
            Allow members to join
          </Act>
        </Row>
      )}
    </EditableProvider>
  );
}

function DirectoryRow({ rule }: { rule?: Rule }) {
  const { room, who, can, what } = useRoomHere();
  const { visibility, setVisibility } = useRoomDirectoryVisibility(room.roomId);
  const listed = useChosenValue(visibility.data, async (next) => setVisibility(!!next));
  const { value } = listed;
  const title = 'Listed in the public directory';
  if (value === undefined) {
    return (
      <Row
        title={title}
        note={visibility.error ? `Couldn’t check whether this ${what} is listed.` : undefined}
      >
        {!!visibility.error && (
          <Act
            icon={Icons.Reload}
            label="Ask the homeserver again"
            onClick={() => visibility.refetch()}
          >
            Try again
          </Act>
        )}
      </Row>
    );
  }
  // Nobody finds anything by a listing that lets nobody in; one that is there can always go.
  const open = rule === 'public' || rule === 'knock' || rule === 'knock_restricted';
  const possible = value || open || rule === undefined;
  return (
    <EditableProvider value={can.stateEvent(StateEvent.RoomCanonicalAlias)}>
      <Toggle
        title={title}
        note={
          possible
            ? `On ${getMxIdServer(who.account)}.`
            : `Only a ${what} that anyone can join, or ask to join, can be listed.`
        }
        value={value}
        disabled={!possible || listed.busy}
        onChange={(next) => listed.choose(next)}
        under={listed.problem && <Problem>{listed.problem}</Problem>}
      />
    </EditableProvider>
  );
}

export function WhoCanJoin() {
  const known = useJoinRule();
  return (
    <Section title="Who can join">
      <RuleRow known={known} />
      <DirectoryRow rule={known.rule} />
    </Section>
  );
}
