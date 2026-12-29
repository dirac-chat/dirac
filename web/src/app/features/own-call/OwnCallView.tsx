import React, { useState } from 'react';
import classNames from 'classnames';
import { Box, Button, Icon, Icons, Spinner, Text, color, toRem } from 'folds';
import { StateEvent } from '../../../types/matrix/room';
import { Announced } from '../../components/Announced';
import { SequenceCard } from '../../components/sequence-card';
import { useCallEmbed, useCallState } from '../../hooks/useCallEmbed';
import { useOwnPermissions } from '../../hooks/useRoomDetails';
import { isPhoneTouchScreen } from '../../hooks/useScreenSize';
import type { OwnCall } from '../../plugins/own-call/OwnCall';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { BeforeCall } from '../call/BeforeCall';
import type { CallViewProps } from '../call/build/types';
import { PictureButtons, SoundButtons, WayOut, WaysOut, useCallMessage } from '../call/callButtons';
import { CallChatButton } from '../call/CallControls';
import { CallOutputButton } from '../call/CallOutputButton';
import { HeldNotice } from '../call/HeldNotice';
import { RefusedDevicesNotice } from '../call/RefusedDevicesNotice';
import { ReplacedWhileCalling } from '../replaced-identity';
import { CallOptions } from './CallOptions';
import { Stage } from './Stage';
import { ownCall, useLasting, useStage } from './useStage';
import * as css from './ownCall.css';

/** A connection that is back within this is nothing to tell of. */
const RECONNECTING_MS = 1_000;

/** That the connection went and is being made again; everybody stays on the screen. */
function Reconnecting({ call }: { call: OwnCall }) {
  const { reconnecting } = useStage(call);
  const shows = useLasting(reconnecting, RECONNECTING_MS);
  return (
    <Announced>
      {shows && (
        <div className={css.Notice}>
          <Spinner size="100" variant="Warning" />
          <Text as="span" size="L400" style={{ color: 'inherit' }}>
            Reconnecting to the call…
          </Text>
        </div>
      )}
    </Announced>
  );
}

function End({ call }: { call: OwnCall }) {
  const leaving = useCallState(call, (one) => one.leaving);
  return (
    <Button
      type="button"
      aria-label="End"
      variant="Critical"
      fill="Solid"
      radii="400"
      style={{ minWidth: toRem(52), padding: 0 }}
      disabled={leaving}
      onClick={() => call.hangup()}
    >
      {leaving ? (
        <Spinner size="200" variant="Critical" fill="Solid" />
      ) : (
        <Icon size="400" src={Icons.PhoneDown} filled />
      )}
    </Button>
  );
}

function Buttons({ call }: { call: OwnCall }) {
  /** Said when the sound could not go where the user wanted it. */
  const [notSwitched, setNotSwitched] = useState<string>();
  return (
    <div className={css.Foot}>
      <Announced>
        {notSwitched && (
          <Text size="T300" align="Center" style={{ color: color.Warning.Main }}>
            {notSwitched}
          </Text>
        )}
      </Announced>
      <SequenceCard className={css.Strip} variant="SurfaceVariant" radii="500">
        <SoundButtons callEmbed={call} />
        <PictureButtons callEmbed={call} />
        <CallOutputButton control={call.control} onFailure={setNotSwitched} />
        <CallChatButton />
        <CallOptions call={call} />
        <End call={call} />
      </SequenceCard>
    </div>
  );
}

/** One call, from the press that starts it. */
function Running({ call }: { call: OwnCall }) {
  const { message, trying } = useCallMessage(call);
  const joined = useCallState(call, (one) => one.joined);
  const failed = !trying && message !== undefined;
  return (
    <div className={css.Body}>
      <div className={css.Upper}>
        {joined && !message ? (
          <>
            <Stage call={call} />
            <Reconnecting call={call} />
          </>
        ) : (
          <div className={css.Stage}>
            <div className={css.Middle}>
              {!failed && <Spinner size="600" variant="Secondary" />}
              {/* There before there is a message, which is said as it appears. */}
              <Announced>
                {message && (
                  <Text
                    size="L400"
                    align="Center"
                    style={failed ? { color: color.Critical.Main } : undefined}
                  >
                    {message}
                  </Text>
                )}
              </Announced>
              {trying && <WayOut name="Cancel" variant="Secondary" onClick={() => call.close()} />}
              {failed && (
                <Box gap="200">
                  <WaysOut callEmbed={call} />
                </Box>
              )}
            </div>
          </div>
        )}
        {!message && (
          <>
            <ReplacedWhileCalling roomId={call.roomId} />
            <RefusedDevicesNotice control={call.control} />
            <HeldNotice control={call.control} />
          </>
        )}
      </div>
      {!message && <Buttons call={call} />}
    </div>
  );
}

/**
 * The call of a room in a build with Dirac's own calls: everybody in it, and
 * one row of buttons; until one is in it, who is and the way in.
 */
export function OwnCallView({ details, direct }: CallViewProps) {
  const { roomId } = details.summary;
  const canCall = useOwnPermissions(details).stateEvent(StateEvent.GroupCallMemberPrefix);
  const running = useCallEmbed();
  return (
    <Box
      className={classNames(ContainerColor({ variant: 'Surface' }), css.Call, {
        [css.OnPhone]: isPhoneTouchScreen(),
      })}
      grow="Yes"
    >
      {running?.roomId === roomId ? (
        <Running call={ownCall(running)} />
      ) : (
        <BeforeCall roomId={roomId} direct={direct} canCall={canCall} />
      )}
    </Box>
  );
}
