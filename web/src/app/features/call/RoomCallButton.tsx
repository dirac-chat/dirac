import React, { CSSProperties } from 'react';
import { Badge, Icon, IconButton, Icons, Text, Tooltip, TooltipProvider, toRem } from 'folds';
import { useRoomCall } from '../../hooks/useCall';
import { useCallStart } from '../../hooks/useCallEmbed';
import { callsLeftOut } from '../../utils/desktop';
import { CALL_BLOCK_HINT } from './callBlocked';
import { useCallBlocked } from './useCallBlocked';

/** The count lies over the phone, near the corner of the button. */
const COUNT_PLACE: CSSProperties = { position: 'absolute', left: toRem(3), top: toRem(3) };

/** A phone, filled and with their number once there are people in the call. */
function CallIcon({ people }: { people: number }) {
  return (
    <>
      {people > 0 && (
        <Badge size="400" radii="Pill" fill="Solid" variant="Critical" style={COUNT_PLACE}>
          <Text size="L400" as="span">
            {people}
          </Text>
        </Badge>
      )}
      <Icon filled={people > 0} src={Icons.Phone} size="400" />
    </>
  );
}

/**
 * Starts the call of a room, or joins the one others are in, at once: with
 * what was on last. `canCall` says whether the account may join one there.
 */
export function RoomCallButton(props: { roomId: string; direct: boolean; canCall: boolean }) {
  const { roomId, direct, canCall } = props;
  const people = useRoomCall(roomId)?.participants.length ?? 0;
  const block = useCallBlocked(roomId, canCall);
  const start = useCallStart(direct);
  if (callsLeftOut()) return null;

  const name = people > 0 ? 'Join Call' : 'Start Call';
  const hint = <Text>{block ? CALL_BLOCK_HINT[block] : name}</Text>;
  return (
    <TooltipProvider offset={4} position="Bottom" tooltip={<Tooltip>{hint}</Tooltip>}>
      {/* On the button itself, which shows its hint also when it is reached by the keyboard. */}
      {(hinted) => (
        <IconButton
          ref={hinted}
          type="button"
          fill="None"
          aria-label={name}
          data-testid="room-call"
          disabled={!!block}
          onClick={() => start(roomId, people > 0)}
          style={{ position: 'relative' }}
        >
          <CallIcon people={people} />
        </IconButton>
      )}
    </TooltipProvider>
  );
}
