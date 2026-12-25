import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { keepsCalls } from '../host/ways';
import type { CallEmbed } from '../plugins/call';
import { CallNow, changesMicrophone, goesOn, OngoingCall } from '../plugins/call/ongoingCall';
import { endShellCall, onAskedOfCall, setShellCall } from '../utils/shellCall';
import { useCallAttempt, useCallError, useCallState } from './useCallEmbed';
import { useRoomSummary } from './useRooms';

/** How long Element Call may take to say that the microphone went on or off. */
const SWITCH_PATIENCE_MS = 3_000;

/** Resolves once the call's buttons change, or after a while without. */
const mediaChange = (embed: CallEmbed): Promise<void> =>
  new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    let stop = () => {};
    const done = () => {
      clearTimeout(timer);
      stop();
      resolve();
    };
    timer = setTimeout(done, SWITCH_PATIENCE_MS);
    stop = embed.control.subscribe(done);
  });

/**
 * Has the app's shell keep the call going while the app is not on the screen, where a shell has
 * to: it hears of the call once Android has said which devices it may have, of each change, and
 * of its end, whatever ended it. What the user asks for outside the page is done here.
 */
export const useOngoingCall = (embed: CallEmbed | undefined): void => {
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
          muted: !media.microphone,
          camera: media.video,
          connected,
        }
      : undefined;
  const latest = useRef(now);
  latest.current = now;
  const waits = now !== undefined && !devicesKnown;

  // The parts of the call, each of which is news.
  const key = now && JSON.stringify(now);
  useEffect(() => {
    if (!keepsCalls()) return;
    // A new frame of the same call leaves things as they are until Android has answered.
    if (waits && ongoing.roomId === latest.current?.roomId) return;
    ongoing.tell(waits ? undefined : latest.current);
  }, [ongoing, key, waits]);
  useEffect(() => () => ongoing.tell(undefined), [ongoing]);

  useEffect(() => {
    if (!keepsCalls() || !embed) return undefined;
    return onAskedOfCall(async ({ request, call, what }) => {
      if (call !== ongoing.id) return;
      if (what === 'end') {
        // The shell hears of the end as of any other.
        embed.hangup();
        return;
      }
      if (changesMicrophone(what, embed.control.microphone)) {
        const changed = mediaChange(embed);
        embed.control.toggleMicrophone().catch(() => undefined);
        await changed;
      }
      if (call === ongoing.id && latest.current) {
        ongoing.tell({ ...latest.current, muted: !embed.control.microphone }, request);
      }
    });
  }, [embed, ongoing]);
};
