import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { AutoDiscoveryInfo } from '../cs-api';
import { useAutoDiscoveryInfo } from './useAutoDiscoveryInfo';
import { useMatrixClient } from './useMatrixClient';
import {
  getWellKnownRtcTransports,
  isLivekitTransport,
  loadHomeserverLivekitSupport,
  peekHomeserverLivekitSupport,
  subscribeHomeserverLivekitSupport,
} from '../plugins/call/rtcTransports';

/** Whether `.well-known` advertises a livekit focus (legacy MSC4143 discovery). */
export const livekitSupport = (autoDiscoveryInfo: AutoDiscoveryInfo): boolean =>
  getWellKnownRtcTransports(autoDiscoveryInfo).some(isLivekitTransport);

/**
 * Whether calls can be started: `.well-known` rtc_foci has a livekit entry, or the
 * homeserver's MSC4143 `/rtc/transports` endpoint lists one. The endpoint is queried at
 * most once per client (only when `.well-known` has nothing) and the result is shared by
 * every caller.
 */
export const useLivekitSupport = (): boolean => {
  const mx = useMatrixClient();
  const autoDiscoveryInfo = useAutoDiscoveryInfo();
  const wellKnownSupport = livekitSupport(autoDiscoveryInfo);

  const homeserverSupport = useSyncExternalStore(
    subscribeHomeserverLivekitSupport,
    useCallback(() => peekHomeserverLivekitSupport(mx), [mx])
  );

  useEffect(() => {
    if (wellKnownSupport || homeserverSupport !== undefined) return;
    loadHomeserverLivekitSupport(mx).catch(() => undefined);
  }, [mx, wellKnownSupport, homeserverSupport]);

  return wellKnownSupport || homeserverSupport === true;
};
