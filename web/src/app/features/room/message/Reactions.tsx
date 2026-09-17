import React, { MouseEventHandler, useCallback, useRef, useState } from 'react';
import { Box, TooltipProvider, as } from 'folds';
import { useSetAtom } from 'jotai';
import classNames from 'classnames';
import { Room } from 'matrix-js-sdk';
import { type Relations } from 'matrix-js-sdk/lib/models/relations';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { eventWithShortcode, factoryEventSentBy } from '../../../utils/matrix';
import { Reaction, ReactionTooltipMsg } from '../../../components/message';
import { EmojiTooltip } from '../../../components/EmojiTooltip';
import { useRelations } from '../../../hooks/useRelations';
import * as css from './styles.css';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import { messageViewerAtom } from './messageViewer';

export type ReactionsProps = {
  room: Room;
  mEventId: string;
  canSendReaction?: boolean;
  relations: Relations;
  onReactionToggle: (targetEventId: string, key: string, shortcode?: string, source?: 'join') => void;
};
export const Reactions = as<'div', ReactionsProps>(
  ({ className, room, relations, mEventId, canSendReaction, onReactionToggle, ...props }, ref) => {
    const mx = useMatrixClient();
    const setViewer = useSetAtom(messageViewerAtom);
    const showTooltips = useMediaQuery('(hover: hover) and (pointer: fine)');
    const [touch, setTouch] = useState(false);
    const touched = useRef(false);
    const myUserId = mx.getUserId();
    const reactions = useRelations(
      relations,
      useCallback((rel) => [...(rel.getSortedAnnotationsByKey() ?? [])], [])
    );

    const handleViewReaction: MouseEventHandler<HTMLButtonElement> = (evt) => {
      evt.stopPropagation();
      evt.preventDefault();
      const key = evt.currentTarget.getAttribute('data-reaction-key');
      setViewer({
        kind: 'reactions',
        room,
        relations,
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
        {reactions.map(([key, events]) => {
          const rEvents = Array.from(events);
          if (rEvents.length === 0 || typeof key !== 'string') return null;
          const myREvent = myUserId ? rEvents.find(factoryEventSentBy(myUserId)) : undefined;
          const isPressed = !!myREvent?.getRelation();

          if (!showTooltips) {
            return (
              <Reaction
                roomId={room.roomId}
                key={key}
                data-reaction-key={key}
                aria-pressed={isPressed}
                reaction={key}
                shortcode={rEvents.find(eventWithShortcode)?.getContent().shortcode}
                count={events.size}
                onClick={canSendReaction ? () => onReactionToggle(mEventId, key, undefined, 'join') : undefined}
                onContextMenu={handleViewReaction}
                onInspect={() =>
                  setViewer({ kind: 'reactions', room, relations, initialKey: key, touch: true })
                }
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
                  <EmojiTooltip emoji={key} roomId={room.roomId}>
                    <ReactionTooltipMsg room={room} reaction={key} events={rEvents} />
                  </EmojiTooltip>
                ) : null
              }
            >
              {(targetRef) => (
                <Reaction
                  roomId={room.roomId}
                  ref={targetRef}
                  data-reaction-key={key}
                  aria-pressed={isPressed}
                  key={key}
                  reaction={key}
                  shortcode={rEvents.find(eventWithShortcode)?.getContent().shortcode}
                  count={events.size}
                  onClick={canSendReaction ? () => onReactionToggle(mEventId, key, undefined, 'join') : undefined}
                  onContextMenu={handleViewReaction}
                  onInspect={() =>
                    setViewer({ kind: 'reactions', room, relations, initialKey: key, touch: true })
                  }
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
