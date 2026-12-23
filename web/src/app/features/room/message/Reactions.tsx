import React, { MouseEventHandler, useRef, useState } from 'react';
import { Box, TooltipProvider, as } from 'folds';
import { useSetAtom } from 'jotai';
import classNames from 'classnames';
import { Reaction, ReactionTooltipMsg } from '../../../components/message';
import { EmojiTooltip } from '../../../components/EmojiTooltip';
import * as css from './styles.css';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import { HOVER_POINTER } from '../../../utils/pointerInput';
import { useMessageViewerAtom } from './messageViewer';
import { EventItem } from '../../../../backend/protocol.gen';
import { useAccount } from '../../../../backend/hooks';
import { useMemberNames } from '../../../hooks/useMembers';
import { shownReactions } from './reactionOrder';

export type ReactionsProps = {
  roomId: string;
  item: EventItem;
  canSendReaction?: boolean;
  onReactionToggle: (itemId: string, key: string, shortcode?: string, source?: 'join') => void;
};
export const Reactions = as<'div', ReactionsProps>(
  ({ className, roomId, item, canSendReaction, onReactionToggle, ...props }, ref) => {
    const myUserId = useAccount();
    const nameOf = useMemberNames(roomId);
    const setViewer = useSetAtom(useMessageViewerAtom());
    const reactions = shownReactions(item.reactions);
    const showTooltips = useMediaQuery(HOVER_POINTER);
    const [touch, setTouch] = useState(false);
    const touched = useRef(false);

    const handleViewReaction: MouseEventHandler<HTMLButtonElement> = (evt) => {
      evt.stopPropagation();
      evt.preventDefault();
      const key = evt.currentTarget.getAttribute('data-reaction-key');
      setViewer({
        kind: 'reactions',
        roomId,
        item,
        initialKey: key ?? undefined,
        touch: touched.current,
      });
    };

    return (
      <Box
        className={classNames(css.ReactionsContainer, className)}
        gap="200"
        wrap="Wrap"
        {...props}
        onTouchStartCapture={() => {
          touched.current = true;
          setTouch(true);
        }}
        onPointerMove={(event) => {
          if (event.pointerType === 'mouse') {
            touched.current = false;
            setTouch(false);
          }
        }}
        ref={ref}
      >
        {reactions.map(({ key, senders, shortcode }) => {
          const isPressed = senders.some((sender) => sender.userId === myUserId);
          const toggle = canSendReaction
            ? () => onReactionToggle(item.id, key, shortcode, 'join')
            : undefined;
          const inspect = () =>
            setViewer({ kind: 'reactions', roomId, item, initialKey: key, touch: true });

          if (!showTooltips) {
            return (
              <Reaction
                roomId={roomId}
                key={key}
                data-reaction-key={key}
                aria-pressed={isPressed}
                reaction={key}
                shortcode={shortcode}
                count={senders.length}
                onClick={toggle}
                onContextMenu={handleViewReaction}
                onInspect={inspect}
                aria-disabled={!canSendReaction}
              />
            );
          }

          return (
            <TooltipProvider
              key={key}
              position="Top"
              tooltip={
                !touch ? (
                  <EmojiTooltip emoji={key} roomId={roomId}>
                    <ReactionTooltipMsg
                      reaction={key}
                      shortcode={shortcode}
                      names={senders.map((sender) => nameOf(sender.userId))}
                    />
                  </EmojiTooltip>
                ) : null
              }
            >
              {(targetRef) => (
                <Reaction
                  roomId={roomId}
                  ref={targetRef}
                  data-reaction-key={key}
                  aria-pressed={isPressed}
                  key={key}
                  reaction={key}
                  shortcode={shortcode}
                  count={senders.length}
                  onClick={toggle}
                  onContextMenu={handleViewReaction}
                  onInspect={inspect}
                  aria-disabled={!canSendReaction}
                />
              )}
            </TooltipProvider>
          );
        })}
      </Box>
    );
  }
);
