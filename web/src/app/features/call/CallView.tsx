import React, { useState } from 'react';
import { useSetAtom } from 'jotai';
import { Box, Text, color } from 'folds';
import type { RoomDetails } from '../../../backend/protocol.gen';
import { StateEvent } from '../../../types/matrix/room';
import { Announced } from '../../components/Announced';
import { useCallAttempt, useCallEmbed, useCallState } from '../../hooks/useCallEmbed';
import { useOwnPermissions } from '../../hooks/useRoomDetails';
import { useRoomSummary } from '../../hooks/useRooms';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import type { CallEmbed } from '../../plugins/call';
import { callPlaceAtom } from '../../state/callEmbed';
import { isCallRoom } from '../../state/rooms';
import { BeforeCall } from './BeforeCall';
import { CallControls } from './CallControls';
import { CallWaysOut, useCallMessage } from './callButtons';
import * as css from './call.css';

/** What became of the call, over its buttons, where its own screen does not say it. */
function CallMessage({ callEmbed }: { callEmbed: CallEmbed | undefined }) {
  const { message, told } = useCallMessage(callEmbed);
  // On a wider window the bar at the foot says it aloud.
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const text = message && !told && (
    <Text size="T300" align="Center" style={{ color: color.Critical.Main }}>
      {message}
    </Text>
  );
  return (
    <>
      {phone ? <Announced>{text}</Announced> : text}
      {text && callEmbed && <CallWaysOut callEmbed={callEmbed} />}
    </>
  );
}

type CallViewProps = {
  details: RoomDetails;
  direct: boolean;
};

/**
 * The call of a room: its screen, while this window is in it, over a strip of
 * buttons. A voice room, which is nothing but its call, shows the way in
 * until then.
 */
export function CallView({ details, direct }: CallViewProps) {
  const { roomId } = details.summary;
  const room = useRoomSummary(roomId) ?? details.summary;
  const canCall = useOwnPermissions(details).stateEvent(StateEvent.GroupCallMemberPrefix);
  const running = useCallEmbed();
  const callEmbed = running?.roomId === roomId ? running : undefined;
  const attempt = useCallAttempt(callEmbed?.roomId);
  const came = useCallState(callEmbed, ({ joined, error }) => joined || error !== undefined);

  // Once in the call it stays on screen until it is over, through a new try too.
  const [entered, setEntered] = useState(false);
  const enters = callEmbed !== undefined && (came || (attempt?.attempt ?? 1) > 1);
  if (enters && !entered) setEntered(true);
  if (!callEmbed && entered) setEntered(false);

  const setPlace = useSetAtom(callPlaceAtom);

  const shown = enters || entered || !isCallRoom(room) ? callEmbed : undefined;
  return (
    <Box grow="Yes" direction="Column" style={{ minWidth: 0 }}>
      {shown ? (
        <div ref={setPlace} className={css.Place} />
      ) : (
        <BeforeCall
          roomId={roomId}
          direct={direct}
          canCall={canCall}
          joining={callEmbed !== undefined}
        />
      )}
      <Box
        className={shown && css.Foot}
        shrink="No"
        direction="Column"
        alignItems="Center"
        gap="200"
      >
        {/* There before there is a message, which is said as it appears. */}
        <CallMessage callEmbed={shown} />
        {shown && <CallControls callEmbed={shown} />}
      </Box>
    </Box>
  );
}
