import React, { ReactNode, useRef, useState } from 'react';
import classNames from 'classnames';
import { Icon, Icons, RectCords, Text, config } from 'folds';
import { AddExistingModal } from '../add-existing';
import { useOpenCreateRoomModal } from '../../state/hooks/createRoomModal';
import { useOpenCreateSpaceModal } from '../../state/hooks/createSpaceModal';
import { Act } from '../preferences/controls';
import { Problem, reasonOf, useAct } from '../preferences/useAct';
import * as rows from '../preferences/rows.css';
import { EntryMenu } from './EntryMenu';
import { EntryRow } from './EntryRow';
import {
  Arrows,
  EntryFace,
  Grip,
  JoinAct,
  MemberCount,
  SuggestedTag,
  WaitingRows,
} from './EntryParts';
import { Option, OptionGroup, OptionLine, OptionMenu } from './Options';
import { Topic } from './Topic';
import type { Movable } from './useArranging';
import type { GroupView, Shown } from './view';
import * as css from './page.css';

/** What can be put into a group, made new or taken from the account's rooms. */
export function AddMenu({ spaceId, name }: { spaceId: string; name: string }) {
  const createRoom = useOpenCreateRoomModal();
  const createSpace = useOpenCreateSpaceModal();
  const button = useRef<HTMLSpanElement>(null);
  const [cords, setCords] = useState<RectCords>();
  const [existing, setExisting] = useState<'room' | 'space'>();
  const label = `Add to ${name}`;
  const then = (act: () => void) => () => {
    setCords(undefined);
    act();
  };
  return (
    <>
      <span ref={button} style={{ display: 'contents' }}>
        <Act
          icon={Icons.Plus}
          label={label}
          onClick={() => setCords(button.current?.firstElementChild?.getBoundingClientRect())}
        >
          Add
        </Act>
      </span>
      <OptionMenu label={label} cords={cords} onClose={() => setCords(undefined)}>
        <OptionGroup>
          <Option icon={Icons.Plus} onClick={then(() => createRoom(spaceId))}>
            New room
          </Option>
          <Option icon={Icons.Hash} onClick={then(() => setExisting('room'))}>
            Existing room
          </Option>
        </OptionGroup>
        <OptionLine />
        <OptionGroup>
          <Option icon={Icons.SpacePlus} onClick={then(() => createSpace(spaceId))}>
            New space
          </Option>
          <Option icon={Icons.Space} onClick={then(() => setExisting('space'))}>
            Existing space
          </Option>
        </OptionGroup>
      </OptionMenu>
      {existing && (
        <AddExistingModal
          parentId={spaceId}
          space={existing === 'space'}
          requestClose={() => setExisting(undefined)}
        />
      )}
    </>
  );
}

/** Why the rooms the account is not in are missing. The rest stays and works. */
function MissingRooms({ problem, onRetry }: { problem: unknown; onRetry: () => void }) {
  if (problem === undefined) return null;
  return (
    <div className={classNames(css.NoticeInGroup, css.Reach)} role="alert">
      <Icon src={Icons.Warning} size="100" />
      <Text className={rows.NoticeText} size="T300">
        The rooms you have not joined could not be loaded. {reasonOf(problem)}
      </Text>
      <Act icon={Icons.Reload} onClick={onRetry}>
        Try again
      </Act>
    </div>
  );
}

export type GroupSectionProps = {
  shown: Shown;
  arranging: boolean;
  phone: boolean;
  folded: boolean;
  onFold: () => void;
  onRetry: () => void;
  /** Whether the account may change what this space lists. */
  may: boolean;
  /** Whether it may change what the space above it lists. */
  mayAbove: boolean;
  held: Movable | undefined;
  sidebar: { has: boolean; put: (inside: boolean) => Promise<void> };
  /** What stands in the first heading besides. */
  extra?: ReactNode;
  /** Shown in place of rooms where there are none. */
  empty?: ReactNode;
};

function GroupHeading({
  group,
  arranging,
  folded,
  onFold,
}: {
  group: GroupView;
  arranging: boolean;
  folded: boolean;
  onFold: () => void;
}) {
  const { top, known, space, counted, rooms } = group;
  const name = top ? 'Rooms' : space.name;
  const words = (
    <>
      {known && !arranging && (
        <Icon
          className={css.Chevron}
          src={folded ? Icons.ChevronRight : Icons.ChevronBottom}
          size="100"
        />
      )}
      {!top && <EntryFace entry={space} size={24} space />}
      <span className={css.GroupTitle}>
        <Text as="span" size="H5" truncate style={{ fontWeight: config.fontWeight.W600 }}>
          {name}
        </Text>
      </span>
      {known && counted && (
        <Text as="span" size="T200" priority="300" data-room-count>
          {rooms.length}
        </Text>
      )}
    </>
  );
  return (
    <h2 className={css.GroupHeading}>
      {known && !arranging ? (
        <button type="button" className={css.GroupName} aria-expanded={!folded} onClick={onFold}>
          {words}
        </button>
      ) : (
        <span className={css.GroupName}>{words}</span>
      )}
    </h2>
  );
}

/** The rooms of one space under its heading, which folds them away. */
export function GroupSection({
  shown: { group, rooms },
  arranging,
  phone,
  folded,
  onFold,
  onRetry,
  may,
  mayAbove,
  held,
  sidebar,
  extra,
  empty,
}: GroupSectionProps) {
  const { spaceId, top, known, space, waiting, problem } = group;
  const doing = useAct();
  const name = top ? 'Rooms' : space.name;
  const what = { roomId: spaceId, from: space.parentId, group: true };
  const open = known && (arranging || !folded);
  return (
    <section
      className={css.Group}
      aria-label={name}
      data-group={spaceId}
      data-first={top}
      data-takes={known && may ? '' : undefined}
    >
      <div
        className={classNames(css.GroupHead, css.Reach)}
        data-heading
        data-dragged={held?.group && held.roomId === spaceId}
      >
        {arranging && !top && mayAbove && <Grip what={what} />}
        <GroupHeading group={group} arranging={arranging} folded={folded} onFold={onFold} />
        {space.suggested && !top && space.standing !== 'joined' && <SuggestedTag />}
        <span className={css.Grow} />
        {!arranging && extra}
        {arranging && !top && mayAbove && <Arrows what={what} name={name} />}
        {!arranging && !known && <MemberCount count={space.members} />}
        {!arranging && !known && (
          <span className={css.Action}>
            <JoinAct entry={space} doing={doing} />
          </span>
        )}
        {!arranging && known && may && <AddMenu spaceId={spaceId} name={top ? space.name : name} />}
        {!arranging && !top && (
          <EntryMenu entry={space} space mayList={mayAbove} doing={doing} sidebar={sidebar} />
        )}
      </div>
      {doing.problem && (
        <div className={css.GroupProblem}>
          <Problem>{doing.problem}</Problem>
        </div>
      )}
      {!known && space.topic && (
        <Topic className={css.GroupTopic} topic={space.topic} of={name} lines={phone ? 2 : 1} />
      )}
      {open && <MissingRooms problem={problem} onRetry={onRetry} />}
      {open && (
        <ul className={css.List} aria-label={name}>
          {rooms.map((entry) => (
            <EntryRow
              key={entry.roomId}
              entry={entry}
              mayList={may}
              arranging={arranging}
              held={held?.roomId === entry.roomId && held.from === spaceId}
              phone={phone}
            />
          ))}
        </ul>
      )}
      {open && <WaitingRows count={waiting} />}
      {open && rooms.length === 0 && waiting === 0 && empty}
    </section>
  );
}
