import { ownerCallMode } from '../../../backend/serverHost';
import { useRoomCall } from '../../hooks/useCall';
import { useCallEmbed } from '../../hooks/useCallEmbed';
import { useDesktopSettings } from '../../hooks/useDesktopSettings';
import { useLivekitSupport } from '../../hooks/useLivekitSupport';
import { areCallsDisabled, webrtcMissing } from '../../utils/desktop';
import { CallBlock, callBlocked } from './callBlocked';

/** Why the call of a room can be neither started nor joined here now, if it cannot. */
export const useCallBlocked = (roomId: string, canCall: boolean): CallBlock | undefined => {
  const call = useRoomCall(roomId);
  const callEmbed = useCallEmbed();
  const livekit = useLivekitSupport();
  const settings = useDesktopSettings();
  const here = callEmbed?.roomId === roomId;

  return callBlocked({
    offOnServer: ownerCallMode() === 'off',
    offInSettings: settings ? settings.callsDisabled : areCallsDisabled(),
    webrtcMissing: webrtcMissing(),
    canCall,
    inOtherCall: callEmbed !== undefined && !here,
    inOtherWindow: !here && call?.mine === true,
    ongoing: (call?.participants.length ?? 0) > 0,
    livekit,
  });
};
