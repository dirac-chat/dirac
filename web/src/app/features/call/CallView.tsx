import React from 'react';
import { useSetAtom } from 'jotai';
import { Box, Scroll, Spinner, Text, color, toRem } from 'folds';
import type { RoomDetails } from '../../../backend/protocol.gen';
import { StateEvent } from '../../../types/matrix/room';
import { Announced } from '../../components/Announced';
import { useCallEmbed, useCallState } from '../../hooks/useCallEmbed';
import { useOwnPermissions } from '../../hooks/useRoomDetails';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import type { CallEmbed } from '../../plugins/call';
import { callPlaceAtom, callRowAtom } from '../../state/callEmbed';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { ReplacedWhileCalling } from '../replaced-identity';
import { BeforeCall } from './BeforeCall';
import { CallControls } from './CallControls';
import { HeldNotice } from './HeldNotice';
import { RefusedDevicesNotice } from './RefusedDevicesNotice';
import { WayOut, WaysOut, useCallMessage } from './callButtons';
import * as css from './call.css';

/** Until the next try comes about, in place of the error page of the last one. */
function NextTry({ callEmbed, message }: { callEmbed: CallEmbed; message: string }) {
  const setRow = useSetAtom(callRowAtom);
  return (
    <Scroll variant="Surface" hideTrack>
      <Box
        className={css.Middle}
        direction="Column"
        alignItems="Center"
        justifyContent="Center"
        gap="300"
      >
        <Spinner size="400" variant="Secondary" />
        <Text size="L400" align="Center">
          {message}
        </Text>
        <Box ref={setRow} shrink="No">
          <WayOut name="Cancel" variant="Secondary" onClick={() => callEmbed.close()} />
        </Box>
      </Box>
    </Scroll>
  );
}

/** What became of the call, in the place of its buttons. */
function CallFailed({ callEmbed, message }: { callEmbed: CallEmbed; message: string }) {
  const setRow = useSetAtom(callRowAtom);
  return (
    <Box ref={setRow} className={css.Foot} alignItems="Center" justifyContent="Center" gap="300">
      <Text size="L400" truncate style={{ color: color.Critical.Main }}>
        {message}
      </Text>
      <WaysOut callEmbed={callEmbed} />
    </Box>
  );
}

type CallViewProps = {
  details: RoomDetails;
  direct: boolean;
};

/**
 * The call of a room: its screen over a strip of buttons while this window is
 * in it, and until then who is in it and the way in.
 */
export function CallView({ details, direct }: CallViewProps) {
  const { roomId } = details.summary;
  const canCall = useOwnPermissions(details).stateEvent(StateEvent.GroupCallMemberPrefix);
  const running = useCallEmbed();
  const callEmbed = running?.roomId === roomId ? running : undefined;
  const joined = useCallState(callEmbed, (embed) => embed.joined);
  const { message, trying } = useCallMessage(callEmbed);
  const setPlace = useSetAtom(callPlaceAtom);
  // On a wider window the bar at the foot says it aloud.
  const says = useScreenSizeContext() === ScreenSize.Mobile ? 'polite' : 'off';

  const failed = !trying && message !== undefined;
  const inCall = callEmbed !== undefined && !trying && (joined || failed);
  return (
    <Box
      className={ContainerColor({ variant: 'Surface' })}
      grow="Yes"
      style={{ minWidth: `min(100%, ${toRem(280)})` }}
    >
      {/* There before there is a message, which is said as it appears. */}
      <Announced aria-live={says}>
        {callEmbed && trying && message && <NextTry callEmbed={callEmbed} message={message} />}
      </Announced>
      {!inCall && !trying && <BeforeCall roomId={roomId} direct={direct} canCall={canCall} />}
      <Box grow={inCall ? 'Yes' : 'No'} direction="Column" style={{ minWidth: 0 }}>
        {inCall && <div ref={setPlace} className={css.Place} />}
        <Announced aria-live={says}>
          {callEmbed && failed && <CallFailed callEmbed={callEmbed} message={message} />}
        </Announced>
        {inCall && !failed && <ReplacedWhileCalling roomId={roomId} />}
        {inCall && !failed && <RefusedDevicesNotice control={callEmbed.control} />}
        {inCall && !failed && <HeldNotice control={callEmbed.control} />}
        {inCall && !failed && <CallControls callEmbed={callEmbed} />}
      </Box>
    </Box>
  );
}
