import { Verification } from '../../../backend/protocol.gen';

/** Under way: neither done nor cancelled. */
export const isLive = (verification: Pick<Verification, 'phase'>): boolean =>
  verification.phase !== 'done' && verification.phase !== 'cancelled';

/** What to call the device on the other side. */
export const otherDeviceLabel = (
  verification: Pick<Verification, 'otherDeviceId' | 'otherDeviceName'>
): string => {
  const { otherDeviceId, otherDeviceName } = verification;
  if (otherDeviceName && otherDeviceId) return `${otherDeviceName} (${otherDeviceId})`;
  return otherDeviceName ?? otherDeviceId ?? 'Your other device';
};
