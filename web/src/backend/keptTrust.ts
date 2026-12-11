import type { Device, DeviceList, Session } from './protocol.gen';

/**
 * A backend that starts over (a new worker after a web update, a server
 * restarted, a reconnect) reads trust again before it knows it, and its first
 * snapshots say so: the session with `verificationChecking` and no answer, the
 * device list as `checking` with rows it has not read yet. The store keeps
 * what it held for those parts until the backend answers, so nothing shown
 * goes blank or back to "Checking…"; the snapshot still says it is being
 * checked, so nothing acts on what is kept (see `freshSessionVerification`
 * and the device list's `ready`). A worse answer replaces it at once.
 */

/** The session, with the last verification read while it is read again. */
export const keepSessionTrust = (held: Session, incoming: Session): Session => {
  if (!incoming.verificationChecking) return incoming;
  if (incoming.verified !== undefined || incoming.verificationError) return incoming;
  if (held.verified === undefined && !held.verificationError) return incoming;
  return { ...incoming, verified: held.verified, verificationError: held.verificationError };
};

const unread = (device: Device) => device.verified === undefined && !device.verificationError;

/** A row as last read, while the same device with the same key is read again. */
const keepRow = (held: Device | undefined, incoming: Device): Device => {
  if (!held || !unread(incoming)) return incoming;
  if (incoming.ed25519Key !== undefined && incoming.ed25519Key !== held.ed25519Key) return incoming;
  return {
    ...incoming,
    hasKeys: incoming.hasKeys ?? held.hasKeys,
    verified: held.verified,
    ed25519Key: incoming.ed25519Key ?? held.ed25519Key,
    verificationError: held.verificationError,
    keysChanged: incoming.keysChanged ?? held.keysChanged,
  };
};

/**
 * The device list while it is read again: the rows as last read, with their
 * trust, and what the new read adds. Only a list that is read (`ready`) or
 * failed takes a row away.
 */
export const keepDeviceTrust = (held: DeviceList, incoming: DeviceList): DeviceList => {
  if (incoming.status !== 'checking') return incoming;
  const before = new Map(held.devices.map((device) => [device.deviceId, device]));
  const devices = incoming.devices.map((device) => keepRow(before.get(device.deviceId), device));
  const now = new Set(incoming.devices.map((device) => device.deviceId));
  held.devices.forEach((device) => {
    // The current device is this sign-in's own: a new one replaces it.
    if (!now.has(device.deviceId) && !device.current) devices.push(device);
  });
  return { ...incoming, devices };
};
