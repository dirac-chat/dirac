import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { CallControl, CallControlEvent, RefusedDevices } from './CallControl';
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

/** The devices the call does not get, for as long as the user is told of it. */
export const useRefusedDevices = (control: CallControl): RefusedDevices =>
  useSyncExternalStore(
    useCallback(
      (onChange) => {
        control.on(CallControlEvent.StateUpdate, onChange);
        return () => {
          control.off(CallControlEvent.StateUpdate, onChange);
        };
      },
      [control]
    ),
    () => control.refusedDevices
  );
