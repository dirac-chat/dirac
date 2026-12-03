import { useEffect, useState } from 'react';
import { CallControl, CallControlEvent } from './CallControl';
import { CallControlState } from './CallControlState';
import type { CallBridge } from './CallBridge';

/** Listens to one of the actions the app answers for Element Call (`HOST_ACTIONS`). */
export const useClientWidgetApiEvent = <T>(
  api: CallBridge | undefined,
  type: string,
  callback: (event: CustomEvent<T>) => void
) => {
  useEffect(() => {
    const listener = callback as (event: CustomEvent) => void;
    api?.on(`action:${type}`, listener);
    return () => {
      api?.off(`action:${type}`, listener);
    };
  }, [api, type, callback]);
};

export const useCallControlState = (control: CallControl): CallControlState => {
  const [state, setState] = useState(control.getState());

  useEffect(() => {
    const handleUpdate = () => {
      setState(control.getState());
    };
    control.on(CallControlEvent.StateUpdate, handleUpdate);
    return () => {
      control.off(CallControlEvent.StateUpdate, handleUpdate);
    };
  }, [control]);

  return state;
};
