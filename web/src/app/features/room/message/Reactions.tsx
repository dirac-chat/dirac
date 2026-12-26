import React, { RefObject, useLayoutEffect, useRef } from 'react';
import classNames from 'classnames';
import { useSetAtom } from 'jotai';
import { TooltipProvider, as } from 'folds';
import type { EventItem, ReactionGroup } from '../../../../backend/protocol.gen';
import { useAccount } from '../../../../backend/hooks';
import { EmojiTooltip } from '../../../components/EmojiTooltip';
import { Reaction, ReactionTooltipMsg } from '../../../components/message';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import { memberNameWithId, useMembersOf } from '../../../hooks/useMembers';
import { usePointerInput } from '../../../hooks/usePointerInput';
import { HOVER_POINTER } from '../../../utils/pointerInput';
import { useMessageViewerAtom } from './messageViewer';
import { shownReactions } from './reactionOrder';
import * as css from './Reactions.css';

type ReactionsProps = {
  roomId: string;
  item: EventItem;
  canSendReaction?: boolean;
  onReactionToggle: (itemId: string, key: string, shortcode?: string, source?: 'join') => void;
};

/** Who gave a reaction. Looked up only while it is pointed at. */
function WhoReacted({ roomId, group }: { roomId: string; group: ReactionGroup }) {
  const userIds = group.senders.map(({ userId }) => userId);
  const memberOf = useMembersOf(roomId, userIds);
  return (
    <EmojiTooltip emoji={group.key} roomId={roomId}>
      <ReactionTooltipMsg
        reaction={group.key}
        shortcode={group.shortcode}
        names={userIds.map((userId) => memberNameWithId(memberOf(userId), userId))}
      />
    </EmojiTooltip>
  );
}

type Tell = (element: HTMLElement | null) => void;

/** Tells the hint which button it belongs to. */
function Anchor({ to, tell }: { to: RefObject<HTMLElement | null>; tell: Tell }) {
  useLayoutEffect(() => tell(to.current), [to, tell]);
  return null;
}

/**
 * The hint of the button that `to` holds. It stands beside the button: that
 * stays when a finger takes over.
 */
function Hint({
  to,
  ...who
}: {
  to: RefObject<HTMLElement | null>;
  roomId: string;
  group: ReactionGroup;
}) {
  return (
    <TooltipProvider position="Top" tooltip={<WhoReacted {...who} />}>
      {(tell) => <Anchor to={to} tell={tell} />}
    </TooltipProvider>
  );
}

type OneReactionProps = Pick<
  ReactionsProps,
  'roomId' | 'item' | 'canSendReaction' | 'onReactionToggle'
> & {
  group: ReactionGroup;
  /** Whether a hint tells who gave it. */
  hinted: boolean;
};

function OneReaction({
  roomId,
  item,
  group,
  hinted,
  canSendReaction,
  onReactionToggle,
}: OneReactionProps) {
  const { key, shortcode, senders } = group;
  const account = useAccount();
  const setViewer = useSetAtom(useMessageViewerAtom());
  const button = useRef<HTMLButtonElement>(null);
  const inspect = (touch?: boolean) =>
    setViewer({ kind: 'reactions', roomId, item, initialKey: key, touch });
  return (
    <>
      <Reaction
        ref={button}
        data-reaction-key={key}
        aria-pressed={senders.some(({ userId }) => userId === account)}
        aria-disabled={!canSendReaction || undefined}
        roomId={roomId}
        reaction={key}
        shortcode={shortcode}
        count={senders.length}
        onClick={() => canSendReaction && onReactionToggle(item.id, key, shortcode, 'join')}
        onInspect={() => inspect(true)}
        onContextMenu={(evt) => {
          evt.preventDefault();
          // Not the menu of the message as well.
          evt.stopPropagation();
          inspect();
        }}
      />
      {hinted && <Hint to={button} roomId={roomId} group={group} />}
    </>
  );
}

/** The reactions below a message: a press gives the same one or takes it back. */
export const Reactions = as<'div', ReactionsProps>(
  (
    { as: Element = 'div', roomId, item, canSendReaction, onReactionToggle, className, ...props },
    ref
  ) => {
    // For a pointer that hovers and none else; asked once for all of them.
    const hovers = useMediaQuery(HOVER_POINTER);
    const touches = usePointerInput() === 'touch';
    const groups = shownReactions(item.reactions);
    if (groups.length === 0) return null;
    return (
      <Element className={classNames(css.Reactions, className)} {...props} ref={ref}>
        {groups.map((group) => (
          <OneReaction
            key={group.key}
            roomId={roomId}
            item={item}
            group={group}
            hinted={hovers && !touches}
            canSendReaction={canSendReaction}
            onReactionToggle={onReactionToggle}
          />
        ))}
      </Element>
    );
  }
);
