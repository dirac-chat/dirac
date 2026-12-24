import React, { memo } from 'react';
import classNames from 'classnames';
import { Icon, Icons, Text } from 'folds';
import { UnreadBadge } from '../../components/unread-badge';
import { Doing, Problem, useAct } from '../preferences/useAct';
import { EntryMenu } from './EntryMenu';
import {
  Arrows,
  EntryFace,
  Grip,
  JoinAct,
  MemberCount,
  SuggestedTag,
  useJoinedFocus,
} from './EntryParts';
import { Topic } from '../../components/topic';
import { usePageActs } from './pageActs';
import { Entry, sameEntry } from './view';
import * as css from './page.css';

type EntryRowProps = {
  entry: Entry;
  /** Whether the account may change what the space above it lists. */
  mayList: boolean;
  arranging: boolean;
  /** Whether it is being dragged. */
  held: boolean;
  phone: boolean;
};

/** Its button, and its menu: in a column of its own where every row can have one. */
function Trailing({ entry, mayList, doing }: { entry: Entry; mayList: boolean; doing: Doing }) {
  const menu = <EntryMenu entry={entry} mayList={mayList} doing={doing} />;
  return (
    <>
      <span
        className={classNames(css.Action, css.Reach)}
        data-empty={mayList && entry.standing === 'joined'}
      >
        <JoinAct entry={entry} doing={doing} />
        {!mayList && menu}
      </span>
      {mayList && menu}
    </>
  );
}

function Name({ entry, arranging }: { entry: Entry; arranging: boolean }) {
  const { open } = usePageActs();
  const { roomId, name, standing, unread, mentioned } = entry;
  const isUnread = unread !== undefined && !arranging;
  if (standing !== 'joined' || arranging) return <span className={css.RowName}>{name}</span>;
  return (
    <button
      type="button"
      className={css.RowOpen}
      data-unread={isUnread}
      onClick={() => open(roomId)}
    >
      {name}
      {isUnread && (
        <span className={css.Spoken}>{mentioned ? `, ${unread} mentions` : ', unread'}</span>
      )}
    </button>
  );
}

/** One room of a group. */
export const EntryRow = memo(
  ({ entry, mayList, arranging, held, phone }: EntryRowProps) => {
    const doing = useAct();
    const { roomId, parentId, name, topic, standing, unread, mentioned, talking } = entry;
    const what = { roomId, from: parentId, group: false };
    const unseen = standing === 'unseen';
    const place = useJoinedFocus<HTMLLIElement>(standing === 'joined', doing);
    return (
      <li
        ref={place}
        className={css.Row}
        data-row={roomId}
        data-standing={standing}
        data-opens={standing === 'joined' && !arranging}
        data-dragged={held}
      >
        {arranging && mayList && <Grip what={what} />}
        <EntryFace entry={entry} size={40} />
        <div className={css.RowText}>
          <div className={css.RowTitle}>
            <Name entry={entry} arranging={arranging} />
            {entry.suggested && <SuggestedTag />}
            {talking > 0 && (
              <span className={css.Tag} data-live="true">
                <Icon src={Icons.VolumeHigh} size="50" />
                <Text as="span" size="T200">
                  {talking} talking
                </Text>
              </span>
            )}
          </div>
          {(topic || unseen) && (
            <Topic
              topic={topic ?? 'Private, deleted, or its server does not answer.'}
              of={name}
              lines={phone ? 2 : 1}
            />
          )}
          <Problem>{doing.problem}</Problem>
        </div>
        {arranging ? (
          mayList && <Arrows what={what} name={name} />
        ) : (
          <>
            {unread !== undefined && (
              <span className={css.Unread} aria-hidden>
                <UnreadBadge highlight={mentioned} count={unread} />
              </span>
            )}
            <MemberCount count={entry.members} />
            <Trailing entry={entry} mayList={mayList} doing={doing} />
          </>
        )}
      </li>
    );
  },
  (a, b) =>
    sameEntry(a.entry, b.entry) &&
    a.mayList === b.mayList &&
    a.arranging === b.arranging &&
    a.held === b.held &&
    a.phone === b.phone
);
