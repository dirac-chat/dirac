import type { RefusedDevices } from '../../plugins/call/CallControl';

const NAMES = { audio: 'microphone', video: 'camera' } as const;
const DEVICES = ['audio', 'video'] as const;

/** What the user reads about the devices the call does not get, a sentence for each reason. */
export const refusedDevicesText = (refused: RefusedDevices, inApp: boolean): string[] => {
  const blocked = DEVICES.filter((device) => refused[device] === 'blocked');
  const unavailable = DEVICES.filter((device) => refused[device] === 'unavailable');
  const place = inApp
    ? 'allow access for Dirac in your system settings'
    : 'allow access in your browser’s site settings';
  const texts: string[] = [];
  if (blocked.length === 2) {
    texts.push(`Microphone and camera blocked. Try each button again or ${place}.`);
  } else if (blocked.length === 1) {
    const name = blocked[0] === 'audio' ? 'Microphone' : 'Camera';
    texts.push(`${name} blocked. Try turning it on again or ${place}.`);
  }
  if (unavailable.length > 0) {
    texts.push(
      `Dirac can’t use the ${unavailable
        .map((device) => NAMES[device])
        .join(' or ')}. Close any other apps using ${
        unavailable.length === 2 ? 'them' : 'it'
      } and try again.`
    );
  }
  return texts;
};
