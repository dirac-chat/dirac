import { useEffect, useState } from 'react';
import { Activity } from '../../../backend/protocol.gen';
import { usePageVisible } from '../../hooks/usePageVisible';
import { usePresenceStream } from '../../hooks/useUserPresence';

/** How long the window goes without input before the account shows as idle. */
export const IDLE_AFTER = 3 * 60_000;

const INPUT_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

/**
 * Whether someone uses the window: active from when it shows or gets input,
 * idle once it has had none for `IDLE_AFTER`.
 */
const useActivity = (visible: boolean): Activity => {
  const [activity, setActivity] = useState<Activity>('active');
  useEffect(() => {
    if (!visible) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let armed = 0;
    const used = () => {
      setActivity('active');
      // Pointer moves come many times a second; the clock restarts at most
      // once a second.
      const now = Date.now();
      if (timer !== undefined && now - armed < 1000) return;
      armed = now;
      clearTimeout(timer);
      timer = setTimeout(() => setActivity('idle'), IDLE_AFTER);
    };
    used();
    INPUT_EVENTS.forEach((name) => window.addEventListener(name, used, { passive: true }));
    return () => {
      clearTimeout(timer);
      INPUT_EVENTS.forEach((name) => window.removeEventListener(name, used));
    };
  }, [visible]);
  return activity;
};

/**
 * Tells the homeserver whether the account is here: online while the window
 * shows and is used, unavailable while it shows but sits unused, offline once
 * it is hidden or closed. The backend sums this up over every window.
 */
export function OwnPresence() {
  const visible = usePageVisible();
  const activity = useActivity(visible);
  usePresenceStream('ownPresence', visible ? { activity } : undefined);
  return null;
}
