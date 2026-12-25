import React, { HTMLAttributes, Ref, useState } from 'react';
import classNames from 'classnames';
import { as } from 'folds';
import type { EventItem, Focus, TimelineItem } from '../../../backend/protocol.gen';
import { useAccount, useStreamList } from '../../../backend/hooks';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { EventReaders } from '../../components/event-readers';
import { PersonFace } from '../../components/PersonFace';
import { memberNameWithId, useMembersOf } from '../../hooks/useMembers';
import { useSetting } from '../../state/preferences';
import { ShownReaders, readersInPlace } from './steadyOrder';
import * as css from './RoomViewFollowing.css';

const FACES = 16;

/** An entry of a timeline, with what finds that timeline. */
type Entry = { item: EventItem; focus: Focus };

const newestSent = (items: readonly TimelineItem[]): EventItem | undefined => {
  for (let at = items.length - 1; at >= 0; at -= 1) {
    const item = items[at];
    if (item.kind === 'event' && item.eventId) return item;
  }
  return undefined;
};

/** As high as the strip of readers, so that nothing moves for want of them. */
export function RoomViewFollowingPlaceholder() {
  return <div className={css.Strip} />;
}

/** The faces of those who have read the newest message, below the message box. */
export const RoomViewFollowing = as<'div', { roomId: string; focus: Focus }>(
  ({ as: Element = 'div', roomId, focus, className, ...props }, ref) => {
    const account = useAccount();
    const [showHidden] = useSetting('showHiddenEvents');
    // The timeline's own parameters: another stream would load it twice.
    const item = newestSent(useStreamList('timeline', { roomId, focus, showHidden }, account));

    // The last ones stay while the timeline is read again.
    const [newest, setNewest] = useState<Entry>();
    const [shown, setShown] = useState<ShownReaders>({ userIds: [] });
    if (item?.eventId && (item !== newest?.item || focus !== newest.focus)) {
      setNewest({ item, focus });
      const others = item.receipts.map(({ userId }) => userId).filter((id) => id !== account);
      setShown(readersInPlace(shown, item.eventId, others));
    }

    const faces = shown.userIds.slice(0, FACES);
    const memberOf = useMembersOf(roomId, faces);
    const [open, setOpen] = useState(false);
    const close = () => setOpen(false);

    const people = faces.map((userId, at) => {
      const member = memberOf(userId);
      return (
        <PersonFace
          key={userId}
          className={css.Face}
          style={{ zIndex: faces.length - at }}
          data-user-id={userId}
          title={memberNameWithId(member, userId)}
          userId={userId}
          member={member}
          asked={32}
        />
      );
    });

    return (
      <>
        {people.length > 0 ? (
          <button
            type="button"
            className={classNames(css.Strip, css.Opens, className)}
            title="Show read receipts"
            aria-label="Show users following the conversation"
            onClick={() => setOpen(true)}
            {...(props as HTMLAttributes<HTMLButtonElement>)}
            ref={ref as Ref<HTMLButtonElement>}
          >
            {people}
          </button>
        ) : (
          <Element className={classNames(css.Strip, className)} {...props} ref={ref} />
        )}
        {open && newest && (
          <DrawerOrModal open requestClose={close} scope="following-read-receipts" label="Seen by">
            <EventReaders
              roomId={roomId}
              item={newest.item}
              focus={newest.focus}
              requestClose={close}
            />
          </DrawerOrModal>
        )}
      </>
    );
  }
);
