import { ownerCallMode } from '../../../backend/serverHost';
import { useRoomCall } from '../../hooks/useCall';
import { useCallEmbed } from '../../hooks/useCallEmbed';
import { useDesktopSettings } from '../../hooks/useDesktopSettings';
import { useLivekitSupport } from '../../hooks/useLivekitSupport';
import { areCallsDisabled, webrtcMissing } from '../../utils/desktop';
import { CallBlock, CallFacts, callBlocked } from './callBlocked';

/** All that decides whether there can be a call in a room, as it is now. */
export const useCallFacts = (roomId: string, canCall: boolean): CallFacts => {
  const call = useRoomCall(roomId);
  const callEmbed = useCallEmbed();
  const livekit = useLivekitSupport();
  const settings = useDesktopSettings();
  const here = callEmbed?.roomId === roomId;

  return {
    offOnServer: ownerCallMode() === 'off',
    offInSettings: settings ? settings.callsDisabled : areCallsDisabled(),
    webrtcMissing: webrtcMissing(),
    canCall,
    inOtherCall: callEmbed !== undefined && !here,
    inOtherWindow: callEmbed === undefined && call?.mine === true,
    ongoing: (call?.members.length ?? 0) > 0,
    livekit,
  };
};

/** Why the call of a room can be neither started nor joined here now, if it cannot. */
export const useCallBlocked = (roomId: string, canCall: boolean): CallBlock | undefined =>
  callBlocked(useCallFacts(roomId, canCall));
