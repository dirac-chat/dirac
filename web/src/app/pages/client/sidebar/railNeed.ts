import type { MessageKeysStatus } from '../../../features/recovery/messageKeys';
import { messageKeysNeedUser } from '../../../features/recovery/messageKeys';
import type { RecoveryNeed } from '../../../features/recovery/recoveryNeed';

/**
 * What the shield on the rail points to: only what is known and needs the
 * user. Nothing under way or unknown makes it show, as keys still loading, a
 * check still running or one that failed: Settings > Devices tells those.
 */
export const railNeed = (
  need: RecoveryNeed | undefined,
  keys: MessageKeysStatus | undefined,
  // A fresh login is unverified for a moment, until it has its identity.
  settled: boolean,
  acknowledged = false
): RecoveryNeed | 'keys' | undefined => {
  if (messageKeysNeedUser(keys) && !acknowledged) return 'keys';
  return need === 'unverified' && !settled ? undefined : need;
};
