import React from 'react';
import { Badge, Icon, IconButton, Icons, Text, Tooltip, TooltipProvider, toRem } from 'folds';
import { useCallEmbed, useCallStart } from '../../hooks/useCallEmbed';
import { useRoomCall } from '../../hooks/useCall';
import { useLivekitSupport } from '../../hooks/useLivekitSupport';
import { useDesktopSettings } from '../../hooks/useDesktopSettings';
import { useCallPreferences } from '../../state/hooks/callPreferences';
import { areCallsDisabled, callsLeftOut, webrtcMissing } from '../../utils/desktop';
import { ownerCallMode } from '../../../backend/serverHost';

type RoomCallButtonProps = {
  roomId: string;
  direct: boolean;
  /** Whether the account may write its call membership in the room. */
  canCall: boolean;
};

/**
 * Starts a call in a room, or joins the one going on there, with the
 * microphone, camera and sound as the user last left them. Shows how many
 * people are in the room's call.
 */
export function RoomCallButton({ roomId, direct, canCall }: RoomCallButtonProps) {
  const callEmbed = useCallEmbed();
  const call = useRoomCall(roomId);
  const livekitSupported = useLivekitSupport();
  const desktopSettings = useDesktopSettings();
  // Fail closed while the desktop settings load, as the call view does.
  const callsDisabled = desktopSettings ? desktopSettings.callsDisabled : areCallsDisabled();
  const startCall = useCallStart(direct);
  const { microphone, video, sound } = useCallPreferences();

  const ongoing = call !== undefined;
  const inOtherCall = callEmbed !== undefined && callEmbed.roomId !== roomId;
  // This device is in the call from another window: a second one here
  // would be refused.
  const inOtherWindow = callEmbed === undefined && call?.mine === true;

  let reason: string | undefined;
  if (callsDisabled) {
    reason =
      ownerCallMode() === 'off'
        ? 'Calls are off on this Dirac server'
        : 'Calls are turned off in Settings, under Desktop App';
  } else if (webrtcMissing()) reason = "This system's web engine cannot make calls";
  else if (!canCall) reason = "You don't have permission to call here";
  else if (inOtherCall) reason = 'End the current call to call here';
  else if (inOtherWindow) reason = 'You are in this call in another window';
  else if (!ongoing && livekitSupported === undefined) {
    reason = 'Asking your homeserver whether it supports calling…';
  } else if (!ongoing && !livekitSupported) reason = 'Your homeserver does not support calling';
  const label = ongoing ? 'Join Call' : 'Start Call';

  if (callsLeftOut()) return null;
  return (
    <TooltipProvider
      position="Bottom"
      offset={4}
      tooltip={
        <Tooltip>
          <Text>{reason ?? label}</Text>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        <IconButton
          fill="None"
          ref={triggerRef}
          style={{ position: 'relative' }}
          disabled={reason !== undefined}
          aria-label={label}
          data-testid="room-call"
          onClick={() => startCall(roomId, ongoing, { microphone, video, sound })}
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
                {call.participants.length}
              </Text>
            </Badge>
          )}
          <Icon size="400" src={Icons.Phone} filled={ongoing} />
        </IconButton>
      )}
    </TooltipProvider>
  );
}
