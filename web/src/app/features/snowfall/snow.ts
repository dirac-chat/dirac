import { mobileOrTablet } from '../../utils/user-agent';
import { hasNoCard } from './card';
import { Scene } from './scene';

// The rail, with the control in it, is mounted afresh with each account's
// client. The snow is the window's, and falls on meanwhile.
const LEFT_MS = 400;

let scene: Scene | undefined;
let wanted = false;
let leaving: number | undefined;
let sparing = mobileOrTablet();

const still = window.matchMedia('(prefers-reduced-motion: reduce)');

const end = () => {
  scene?.end();
  scene = undefined;
};
const begin = (since: boolean) => {
  const root = document.getElementById('root');
  if (!root) return;
  try {
    // The suites run where little can be spared, and look at what others see.
    const steady = 'steadySnow' in window;
    const lies = still.matches || (!steady && hasNoCard());
    scene = new Scene(root, { since, still: lies, sparing, steady, onFault: end });
  } catch (error) {
    // The app does without it.
    window.reportError(error);
  }
};

const onMotion = () => {
  if (!scene) return;
  end();
  if (wanted) begin(true);
};

// Only some browsers tell. On a phone it is sparing anyhow.
type Battery = EventTarget & { charging: boolean };
const { getBattery } = navigator as { getBattery?: () => Promise<Battery> };
if (!sparing) {
  getBattery
    ?.call(navigator)
    .then((battery) => {
      const look = () => {
        sparing = !battery.charging;
        scene?.spare(sparing);
      };
      battery.addEventListener('chargingchange', look);
      look();
    })
    .catch(() => undefined);
}

/** Lets it snow until the returned function is called; `since`: it did already. */
export const letItSnow = (since: boolean): (() => void) => {
  wanted = true;
  window.clearTimeout(leaving);
  if (scene) scene.stay();
  else {
    still.addEventListener('change', onMotion);
    begin(since);
  }
  return () => {
    wanted = false;
    leaving = window.setTimeout(() => {
      still.removeEventListener('change', onMotion);
      scene?.melt(end);
    }, LEFT_MS);
  };
};

/** For the suites: what of it there is. */
Object.defineProperty(window, 'snowfall', { configurable: true, get: () => scene?.count() });
