import React, { useEffect, useRef } from 'react';
import { Icon, IconButton, Icons, Text, toRem } from 'folds';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { millify } from '../../plugins/millify';
import { nameInitials } from '../../utils/common';
import { focusLost } from '../../utils/dom';
import { Face } from '../preferences/faces';
import { Act } from '../preferences/controls';
import type { Doing } from '../preferences/useAct';
import { GripIcon } from './BrowseRoomsIcon';
import { usePageActs } from './pageActs';
import type { Movable } from './useArranging';
import type { Entry } from './view';
import * as css from './page.css';

/** The picture of a room, or the sign that says what kind it is and who can join. */
export function EntryFace({ entry, size, space }: { entry: Entry; size: number; space?: boolean }) {
  return (
    <Face size={size} round={size / 4}>
      <RoomAvatar
        roomId={entry.roomId}
        src={entry.picture}
        alt=""
        renderFallback={() =>
          space ? (
            <Text as="span" size={size > 30 ? 'H4' : 'T200'}>
              {nameInitials(entry.name)}
            </Text>
          ) : (
            <RoomIcon size="200" filled joinRule={entry.joinRule} roomType={entry.roomType} />
          )
        }
      />
    </Face>
  );
}

export function SuggestedTag() {
  return (
    <span className={css.Tag}>
      <Text as="span" size="T200">
        Suggested
      </Text>
    </span>
  );
}

export function MemberCount({ count }: { count: number | undefined }) {
  if (count === undefined) return null;
  const words = `${count} ${count === 1 ? 'member' : 'members'}`;
  return (
    <span className={css.Count} title={words}>
      <Icon src={Icons.User} size="100" aria-hidden />
      <Text as="span" size="T200" aria-hidden>
        {millify(count)}
      </Text>
      <span className={css.Spoken}>{words}</span>
    </span>
  );
}

/**
 * Where the button that joined it stood: once it is `open`, that button is
 * gone, and the keyboard goes on at the name.
 */
export const useJoinedFocus = <T extends HTMLElement>(open: boolean, doing: Doing) => {
  const place = useRef<T>(null);
  const joining = useRef(false);
  useEffect(() => {
    if (doing.busy && !open) joining.current = true;
    if (!open || !joining.current) return;
    joining.current = false;
    if (focusLost()) place.current?.querySelector('button')?.focus({ preventScroll: true });
  }, [open, doing.busy]);
  return place;
};

/** The way into a room or space the account is not in, or why there is none. */
export function JoinAct({ entry, doing }: { entry: Entry; doing: Doing }) {
  const { join } = usePageActs();
  const { standing, name, parentId, roomId } = entry;
  if (standing === 'closed') {
    return (
      <Text as="span" size="T200" className={css.ClosedWords}>
        Invite only
      </Text>
    );
  }
  if (standing !== 'open') return null;
  const words = doing.problem ? 'Try again' : 'Join';
  return (
    <Act
      busy={doing.busy}
      label={`${words}: ${name}`}
      onClick={() => doing.run(() => join(parentId, roomId))}
    >
      {words}
    </Act>
  );
}

export function Grip({ what }: { what: Movable }) {
  const { grab } = usePageActs();
  return (
    <span
      className={css.Grip}
      data-grip
      data-no-swipe
      aria-hidden
      onPointerDown={(evt) => grab(evt, what)}
    >
      <Icon src={GripIcon} size="200" />
    </span>
  );
}

/** Up and down, for the keyboard and for those who would rather press. */
export function Arrows({ what, name }: { what: Movable; name: string }) {
  const { step, move } = usePageActs();
  const arrow = (down: boolean) => {
    const next = step(what, down);
    // At its end a button keeps the focus: `disabled` would drop it.
    return (
      <IconButton
        className={down ? css.ArrowDown : css.ArrowUp}
        size="300"
        radii="300"
        variant="SurfaceVariant"
        aria-label={`Move ${name} ${down ? 'down' : 'up'}`}
        aria-disabled={!next}
        data-arrow={`${what.roomId} ${down ? 'down' : 'up'}`}
        onClick={() => next && move(next, down)}
      >
        <Icon src={down ? Icons.ChevronBottom : Icons.ChevronTop} size="100" />
      </IconButton>
    );
  };
  return (
    <span className={css.Arrows}>
      {arrow(false)}
      {arrow(true)}
    </span>
  );
}

const WIDTHS = [
  [200, 358],
  [322, 524],
  [299, 473],
];

/** Gray rows where rooms will stand once the homeserver has told of them. */
export function WaitingRows({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <div role="status" aria-label="Loading more rooms" data-waiting>
      {WIDTHS.slice(0, count).map(([name, topic]) => (
        <div key={name} className={css.Waiting} aria-hidden>
          <span className={css.WaitingFace} />
          <span className={css.WaitingLines}>
            <span
              className={css.WaitingLine}
              style={{ height: toRem(13), width: `min(${toRem(name)}, 60%)` }}
            />
            <span
              className={css.WaitingLine}
              style={{ height: toRem(9), width: `min(${toRem(topic)}, 90%)` }}
            />
          </span>
        </div>
      ))}
    </div>
  );
}
