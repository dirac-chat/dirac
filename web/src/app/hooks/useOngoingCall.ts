import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useStore } from 'jotai';
import { keepsCalls } from '../host/ways';
import { CallNow, doAsked, goesOn, OngoingCall } from '../plugins/call/ongoingCall';
import { callEmbedAtom } from '../state/callEmbed';
import { endShellCall, onAskedOfCall, setShellCall } from '../utils/shellCall';
import { useCallAttempt, useCallEmbed, useCallError, useCallState } from './useCallEmbed';
import { useRoomSummary } from './useRooms';

/**
 * Has the app's shell keep the call going while the app is not on the screen, where a shell has
 * to: it hears of the call once Android has said which devices it may have, of each change, and
 * of its end, whatever ended it. What is asked for outside the page is done here, by the user or
 * for a phone call.
 */
export const useOngoingCall = (): void => {
  const store = useStore();
  const embed = useCallEmbed();
  const [ongoing] = useState(() => new OngoingCall({ set: setShellCall, end: endShellCall }));
  const summary = useRoomSummary(embed?.roomId ?? '');
  const error = useCallError(embed);
  const phase = useCallAttempt(embed?.roomId)?.phase;
  const connected = useCallState(embed, (call) => call.connected) === true;
  const devicesKnown = useCallState(embed, (call) => call.devicesKnown) === true;
  const media = useSyncExternalStore(
    useCallback(
      (onChange: () => void) => embed?.control.subscribe(onChange) ?? (() => undefined),
      [embed]
    ),
    () => embed?.control.getSnapshot()
  );

  const now: CallNow | undefined =
    embed && media && goesOn(error, phase)
      ? {
          account: embed.account,
          roomId: embed.roomId,
          name: summary?.name ?? embed.roomId,
          direct: summary?.isDirect === true,
          muted: !media.heard,
          camera: media.seen,
          held: media.silent,
          connected,
        }
      : undefined;
  const latest = useRef(now);
  latest.current = now;
  const waits = now !== undefined && !devicesKnown;

  // For as long as the page is there, and not for each frame: what is asked while a new one is
  // made is for it too.
  useEffect(() => {
    if (!keepsCalls()) return undefined;
    const { ready, stop } = onAskedOfCall(async ({ request, call, what }) => {
      const asked = store.get(callEmbedAtom);
      if (!asked || call !== ongoing.id || asked.roomId !== ongoing.roomId) return;
      if (what === 'end') {
        // The shell hears of the end as of any other.
        asked.hangup();
        return;
      }
      await doAsked(what, asked.control);
      const running = store.get(callEmbedAtom);
      if (!running || call !== ongoing.id || !latest.current) return;
      const { heard, seen, silent } = running.control.getSnapshot();
      ongoing.tell({ ...latest.current, muted: !heard, camera: seen, held: silent }, request);
    });
    ongoing.waitFor(ready);
    return stop;
  }, [store, ongoing]);

  // The parts of the call, each of which is news.
  const key = now && JSON.stringify(now);
  useEffect(() => {
    if (!keepsCalls()) return;
    // A new frame of the same call leaves things as they are until Android has answered.
    if (waits && ongoing.roomId === latest.current?.roomId) return;
    ongoing.tell(waits ? undefined : latest.current);
  }, [ongoing, key, waits]);
  useEffect(() => () => ongoing.tell(undefined), [ongoing]);
};
