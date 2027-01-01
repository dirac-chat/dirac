import React, { ReactNode, RefCallback, useState } from 'react';
import classNames from 'classnames';
import { useSetAtom } from 'jotai';
import { Box, Button, Icon, Icons, Spinner, Text, color, toRem } from 'folds';
import { StateEvent } from '../../../types/matrix/room';
import { Announced } from '../../components/Announced';
import { SequenceCard } from '../../components/sequence-card';
import { useCallEmbed, useCallState } from '../../hooks/useCallEmbed';
import { useOwnPermissions } from '../../hooks/useRoomDetails';
import { useCallAboveChat } from '../../hooks/useCallAboveChat';
import { isPhoneTouchScreen } from '../../hooks/useScreenSize';
import type { OwnCall } from '../../plugins/own-call/OwnCall';
import { callRowAtom } from '../../state/callEmbed';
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
import { useParts } from './least';
import { Stage } from './Stage';
import { ownCall, useLasting, useStage } from './useStage';
import * as css from './ownCall.css';

/** A connection that is back within this is nothing to tell of. */
const RECONNECTING_MS = 1_000;

/** A call that has not had a way for sound and pictures yet. */
const CONNECTING = 'Still connecting to the call…';

/** That there is no connection yet, or that it went and is being made again; everybody stays on the screen. */
function Connecting({ call }: { call: OwnCall }) {
  const { connecting, reconnecting } = useStage(call);
  const again = useLasting(reconnecting, RECONNECTING_MS);
  return (
    <Announced>
      {(connecting || again) && (
        <div className={css.Notice}>
          <Spinner size="100" variant="Warning" />
          <Text as="span" size="L400" style={{ color: 'inherit' }}>
            {connecting ? CONNECTING : 'Reconnecting to the call…'}
          </Text>
        </div>
      )}
    </Announced>
  );
}

type Part = RefCallback<HTMLElement>;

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

function Buttons({ call, part }: { call: OwnCall; part: Part }) {
  /** Said when the sound could not go where the user wanted it. */
  const [notSwitched, setNotSwitched] = useState<string>();
  const setRow = useSetAtom(callRowAtom);
  return (
    <div ref={part} className={css.Foot}>
      <Announced>
        {notSwitched && (
          <Text size="T300" align="Center" style={{ color: color.Warning.Main }}>
            {notSwitched}
          </Text>
        )}
      </Announced>
      <SequenceCard ref={setRow} className={css.Strip} variant="SurfaceVariant" radii="500">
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

/**
 * The view, and how high it has to be above a chat: as high as what the ref is put on. The
 * `people` are what it can be without.
 */
function Place({ people, children }: { people: boolean; children: (part: Part) => ReactNode }) {
  const [view, part] = useParts(people);
  // On an open foldable the call is low where its chat stands below it, not where the
  // phone lies on its side: the buttons stay under the people.
  const above = useCallAboveChat();
  return (
    <Box
      ref={view}
      className={classNames(ContainerColor({ variant: 'Surface' }), css.Call, {
        [css.OnPhone]: isPhoneTouchScreen() && !above,
      })}
      grow="Yes"
    >
      {children(part)}
    </Box>
  );
}

/** One call, from the press that starts it. */
function Running({ call }: { call: OwnCall }) {
  const { message, trying } = useCallMessage(call);
  const joined = useCallState(call, (one) => one.joined);
  const failed = !trying && message !== undefined;
  const shown = !!joined && !message;
  const { connecting } = useStage(call);
  const said = message ?? (connecting ? CONNECTING : undefined);
  const setRow = useSetAtom(callRowAtom);
  return (
    <Place people={shown}>
      {(part) => (
        <div className={css.Body}>
          <div className={css.Upper}>
            {shown ? (
              <>
                <div className={css.People}>
                  <Stage call={call} />
                </div>
                <Connecting call={call} />
              </>
            ) : (
              <div ref={part} className={css.Message}>
                {!failed && <Spinner size="600" variant="Secondary" />}
                {/* There before there is a message, which is said as it appears. */}
                <Announced>
                  {said && (
                    <Text
                      size="L400"
                      align="Center"
                      style={failed ? { color: color.Critical.Main } : undefined}
                    >
                      {said}
                    </Text>
                  )}
                </Announced>
                {trying && (
                  <Box ref={setRow}>
                    <WayOut name="Cancel" variant="Secondary" onClick={() => call.close()} />
                  </Box>
                )}
                {failed && (
                  <Box ref={setRow} gap="200">
                    <WaysOut callEmbed={call} />
                  </Box>
                )}
              </div>
            )}
            {!message && (
              <div ref={part} className={css.Notices}>
                <ReplacedWhileCalling roomId={call.roomId} />
                <RefusedDevicesNotice control={call.control} />
                <HeldNotice control={call.control} />
              </div>
            )}
          </div>
          {!message && <Buttons call={call} part={part} />}
        </div>
      )}
    </Place>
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
  return running?.roomId === roomId ? (
    <Running call={ownCall(running)} />
  ) : (
    <Place people={false}>
      {(part) => <BeforeCall roomId={roomId} direct={direct} canCall={canCall} wayIn={part} />}
    </Place>
  );
}
