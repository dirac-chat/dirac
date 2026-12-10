import { ua, isAndroid } from './user-agent';
import { isDesktopApp, isTauriApp } from './desktop';
import { desktopTabHost, serverHostAvailable } from '../../backend/serverHost';

// Two small wordlists combined into a "brave-otter" style id. ~70×70 ≈ 4900
// combinations — more than enough to keep a handful of same-platform instances
// visually distinct in the Matrix device list. Collisions are harmless (two
// devices just look alike), so a cryptographically perfect space isn't needed.
const ADJECTIVES = [
  'amber',
  'azure',
  'bold',
  'brave',
  'bright',
  'brisk',
  'calm',
  'clever',
  'cosmic',
  'crimson',
  'crisp',
  'dapper',
  'eager',
  'electric',
  'fancy',
  'fleet',
  'gentle',
  'golden',
  'happy',
  'hidden',
  'humble',
  'icy',
  'jolly',
  'keen',
  'lively',
  'lucky',
  'lunar',
  'mellow',
  'merry',
  'mighty',
  'misty',
  'noble',
  'plucky',
  'polar',
  'proud',
  'quiet',
  'rapid',
  'royal',
  'rustic',
  'sage',
  'scarlet',
  'shy',
  'silent',
  'silver',
  'sleek',
  'snowy',
  'solar',
  'spry',
  'stout',
  'sunny',
  'swift',
  'teal',
  'tidy',
  'vivid',
  'witty',
  'zesty',
];

const NOUNS = [
  'otter',
  'falcon',
  'maple',
  'river',
  'comet',
  'badger',
  'heron',
  'cedar',
  'lynx',
  'puffin',
  'willow',
  'raven',
  'finch',
  'birch',
  'panda',
  'koala',
  'marmot',
  'ferret',
  'gecko',
  'sparrow',
  'walrus',
  'beaver',
  'bison',
  'crane',
  'dolphin',
  'egret',
  'ibex',
  'jackal',
  'kestrel',
  'lemur',
  'meerkat',
  'newt',
  'osprey',
  'pelican',
  'quail',
  'robin',
  'salmon',
  'tapir',
  'urchin',
  'vole',
  'wombat',
  'yak',
  'zebra',
  'antler',
  'boulder',
  'canyon',
  'delta',
  'ember',
  'fjord',
  'glade',
  'harbor',
  'isle',
  'meadow',
  'pebble',
  'summit',
  'thistle',
];

// Uniform random index, preferring the crypto RNG when present and falling back
// to Math.random in environments that lack it (older webviews, tests).
const randomIndex = (length: number): number => {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj?.getRandomValues) {
    const buf = new Uint32Array(1);
    cryptoObj.getRandomValues(buf);
    return buf[0] % length;
  }
  return Math.floor(Math.random() * length);
};

const pick = <T>(list: T[]): T => list[randomIndex(list.length)];

// A short human-recognizable id like "brave-otter" used to tell apart multiple
// instances of the same platform in the Matrix device list.
export const generateInstanceId = (): string => `${pick(ADJECTIVES)}-${pick(NOUNS)}`;

const normalizeOsName = (osName?: string): string | undefined => {
  if (!osName) return undefined;
  if (osName === 'Mac OS') return 'macOS';
  return osName;
};

// Human-readable description of the running platform, e.g. "Desktop (Windows)",
// "Android", or "Web (Chrome on Linux)". Combined with the client name and an
// instance id to form the full device display name.
const platformDescriptor = (): string => {
  const parsed = ua();
  const osName = normalizeOsName(parsed.os.name);

  // Native Android shell. An Android *browser* is not a Tauri app, so it falls
  // through to the web branch below and reads as "Web (Chrome on Android)".
  if (isAndroid() && isTauriApp()) return 'Android';

  // Tauri desktop shell.
  if (isDesktopApp()) return osName ? `Desktop (${osName})` : 'Desktop';

  // A browser tab of the desktop app: the session lives in the app.
  if (desktopTabHost()) return osName ? `Desktop (${osName})` : 'Desktop';

  // A Dirac server: the session lives on the server, whatever browser shows it.
  if (serverHostAvailable()) return 'Server';

  // Everything else is a browser build.
  const browserName = parsed.browser.name;
  if (browserName && osName) return `Web (${browserName} on ${osName})`;
  if (browserName) return `Web (${browserName})`;
  if (osName) return `Web (${osName})`;
  return 'Web';
};

// Build the Matrix device display name sent at login/registration, shaped as
//   "<client> <platform> · <instance id>"
// e.g. "Dirac Desktop (Windows) · brave-otter". The platform part identifies
// where the session runs; the instance id disambiguates multiple sessions on
// the same platform. A random id is always appended because the account's
// existing-device list is only available after authenticating, so we can't
// detect a name clash beforehand.
export const getDeviceDisplayName = (clientName: string): string =>
  `${clientName} ${platformDescriptor()} · ${generateInstanceId()}`;
