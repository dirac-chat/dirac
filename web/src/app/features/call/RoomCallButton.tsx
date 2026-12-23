import React from 'react';
import { Badge, Icon, IconButton, Icons, Text, Tooltip, TooltipProvider, toRem } from 'folds';
import { useRoomCall } from '../../hooks/useCall';
import { useCallStart } from '../../hooks/useCallEmbed';
import { callsLeftOut } from '../../utils/desktop';
import { CALL_BLOCK_HINT } from './callBlocked';
import { useCallBlocked } from './useCallBlocked';

type RoomCallButtonProps = {
  roomId: string;
  direct: boolean;
  /** Whether the account may join a call in the room. */
  canCall: boolean;
};

/** Starts the call of a room, or joins the one others are in, at once. */
export function RoomCallButton({ roomId, direct, canCall }: RoomCallButtonProps) {
  const people = useRoomCall(roomId)?.participants.length ?? 0;
  const startCall = useCallStart(direct);
  const block = useCallBlocked(roomId, canCall);
  if (callsLeftOut()) return null;

  const ongoing = people > 0;
  const name = ongoing ? 'Join Call' : 'Start Call';
  return (
    <TooltipProvider
      position="Bottom"
      offset={4}
      tooltip={
        <Tooltip>
          <Text>{block ? CALL_BLOCK_HINT[block] : name}</Text>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        // A button that is off tells of no pointer: its hint hangs on what is around it.
        <span ref={triggerRef} style={{ display: 'inline-flex' }}>
          <IconButton
            type="button"
            fill="None"
            style={{ position: 'relative' }}
            data-testid="room-call"
            aria-label={name}
            disabled={block !== undefined}
            onClick={() => startCall(roomId, ongoing)}
          >
            {ongoing && (
              <Badge
                style={{ position: 'absolute', left: toRem(3), top: toRem(3) }}
                variant="Critical"
                size="400"
                fill="Solid"
                radii="Pill"
              >
                <Text as="span" size="L400">
                  {people}
                </Text>
              </Badge>
            )}
            <Icon size="400" src={Icons.Phone} filled={ongoing} />
          </IconButton>
        </span>
      )}
    </TooltipProvider>
  );
}
