import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { keepsCalls } from '../host/ways';
import type { CallEmbed } from '../plugins/call';
import { CallControlEvent } from '../plugins/call/CallControl';
import type { CallAttemptPhase } from '../plugins/call/CallRetry';
import type { CallErrorReason } from '../plugins/call/CallTeardown';
import { CallNow, changesMicrophone, goesOn, OngoingCall } from '../plugins/call/ongoingCall';
import { endShellCall, onAskedOfCall, setShellCall } from '../utils/shellCall';
import { useCallConnected } from './useCallEmbed';
import { useRoomSummary } from './useRooms';

/** How long Element Call may take to say that the microphone went on or off. */
const SWITCH_PATIENCE_MS = 3_000;

/** Resolves once the call's buttons change, or after a while without. */
const mediaChange = (embed: CallEmbed): Promise<void> =>
  new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const done = () => {
      clearTimeout(timer);
      embed.control.off(CallControlEvent.StateUpdate, done);
      resolve();
    };
    timer = setTimeout(done, SWITCH_PATIENCE_MS);
    embed.control.on(CallControlEvent.StateUpdate, done);
  });

/**
 * Has the app's shell keep the call going while the app is not on the screen, where a shell has
 * to: it hears of the call once Android has said which devices it may have, of each change, and
 * of its end, whatever ended it. What the user asks for outside the page is done here.
 */
export const useOngoingCall = (
  embed: CallEmbed | undefined,
  error: CallErrorReason | undefined,
  phase: CallAttemptPhase | undefined
): void => {
  const [ongoing] = useState(
    () => new OngoingCall({ set: setShellCall, end: endShellCall })
  );
  const summary = useRoomSummary(embed?.roomId ?? '');
  const connected = useCallConnected(embed);
  const media = useSyncExternalStore(
    useCallback(
      (onChange: () => void) => {
        embed?.control.on(CallControlEvent.StateUpdate, onChange);
        return () => {
          embed?.control.off(CallControlEvent.StateUpdate, onChange);
        };
      },
      [embed]
    ),
    () => embed?.control.getState()
  );
  const [answered, setAnswered] = useState<CallEmbed>();
  useEffect(() => {
    embed?.permissionReady.then(() => setAnswered(embed));
  }, [embed]);

  const now: CallNow | undefined =
    embed && media && goesOn(error, phase)
      ? {
          account: embed.call.account,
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
  const waits = now !== undefined && answered !== embed;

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
