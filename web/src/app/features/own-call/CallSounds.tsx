import { useCallState } from '../../hooks/useCallEmbed';
import { useCallControlState } from '../../plugins/call/hooks';
import type { RunningCall } from '../../plugins/call/running';
import { useCallEffects, useRinging } from './effects';
import { useCallScreenSettings } from './settings';
import { ownCall, useStage } from './useStage';

/** What a call sounds like beside the people in it. It shows nothing. */
export function CallSounds({ call }: { call: RunningCall }) {
  const { people, reactions, ringing } = useStage(ownCall(call));
  const settings = useCallScreenSettings();
  const { sound } = useCallControlState(call.control);
  const leaving = useCallState(call, (one) => one.leaving);
  useCallEffects(people, reactions, settings, sound);
  useRinging(ringing && sound && !leaving, settings.soundsVolume);
  return null;
}
