import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useAlive } from './useAlive';

export enum AsyncStatus {
  Idle = 'idle',
  Loading = 'loading',
  Success = 'success',
  Error = 'error',
}

/**
 * Where an asynchronous call stands. While it runs again, and after it failed,
 * `previous` is the last answer it had: read it with `lastData`.
 */
export type AsyncState<D, E = unknown> =
  | { status: AsyncStatus.Idle }
  | { status: AsyncStatus.Loading; previous?: D }
  | { status: AsyncStatus.Success; data: D }
  | { status: AsyncStatus.Error; error: E; previous?: D };

type AsyncCallback<TArgs extends unknown[], TData> = (...args: TArgs) => Promise<TData>;

/** The newest answer a state has, to show until the next one arrives. */
export const lastData = <D, E>(state: AsyncState<D, E>): D | undefined => {
  if (state.status === AsyncStatus.Idle) return undefined;
  return state.status === AsyncStatus.Success ? state.data : state.previous;
};

/**
 * The state after `last`, for a component that keeps it itself: loading takes
 * over the last answer, unless it is for something else (`same` is false).
 */
export function nextAsyncState<D, E>(
  last: AsyncState<D, E>,
  next: AsyncState<D, E>,
  same = true
): AsyncState<D, E> {
  if (next.status !== AsyncStatus.Loading) return next;
  const previous = same ? lastData(last) : undefined;
  return { status: next.status, previous };
}

/**
 * What a call answers with. Its failure is in the state, so a caller that does
 * not wait for it, as a button, leaves no uncaught error behind.
 */
const reported = <T>(answer: Promise<T>): Promise<T> => {
  answer.catch(() => undefined);
  return answer;
};

/**
 * Wraps `asyncCallback` so that `onStateChange` hears how the newest call goes.
 * A call made before it falls silent, and rejects for whoever waits for it.
 */
export const useAsync = <TData, TError, TArgs extends unknown[]>(
  asyncCallback: AsyncCallback<TArgs, TData>,
  onStateChange: (state: AsyncState<TData, TError>) => void
): AsyncCallback<TArgs, TData> => {
  const alive = useAlive();
  const newestCall = useRef(0);
  const answer = useRef<{ of: typeof asyncCallback; data: TData }>(undefined);

  const run: AsyncCallback<TArgs, TData> = useCallback(
    async (...args) => {
      newestCall.current += 1;
      const call = newestCall.current;
      const tell = (state: AsyncState<TData, TError>) => {
        if (alive() && newestCall.current === call) onStateChange(state);
      };
      /** What a state without an answer of its own still carries. */
      const kept = () =>
        answer.current?.of === asyncCallback ? { previous: answer.current.data } : undefined;

      // Starts now. One that throws before it has a promise fails like any other.
      const work = (async () => asyncCallback(...args))();
      // After the caller's own turn, where React can draw. It has to at once:
      // a button is disabled before a second click arrives.
      await null;
      flushSync(() => tell({ status: AsyncStatus.Loading, ...kept() }));

      const refuseOlder = () => {
        if (newestCall.current !== call) throw new Error('A newer call replaced this one');
      };
      let data: TData;
      try {
        data = await work;
      } catch (error) {
        refuseOlder();
        tell({ status: AsyncStatus.Error, error: error as TError, ...kept() });
        throw error;
      }
      refuseOlder();
      answer.current = { of: asyncCallback, data };
      tell({ status: AsyncStatus.Success, data });
      return data;
    },
    [asyncCallback, onStateChange, alive]
  );

  return useCallback((...args: TArgs) => reported(run(...args)), [run]);
};

/** The state of an asynchronous callback, and the function that calls it. */
export const useAsyncCallback = <TData, TError, TArgs extends unknown[]>(
  asyncCallback: AsyncCallback<TArgs, TData>
): [AsyncState<TData, TError>, AsyncCallback<TArgs, TData>] => {
  const [state, setState] = useState<AsyncState<TData, TError>>({ status: AsyncStatus.Idle });
  return [state, useAsync(asyncCallback, setState)];
};

/**
 * What `read` answers, for a view that shows it from the start: asked on
 * mounting and for each new `read`. The function asks once more.
 */
export function useAsyncCallbackValue<TData, TError>(read: AsyncCallback<[], TData>) {
  const asked = useAsyncCallback<TData, TError, []>(read);
  const ask = asked[1];

  useEffect(() => {
    const failed = () => {
      // Nobody waits for this call: the view finds the error in the state.
    };
    ask().then(undefined, failed);
  }, [ask]);

  return asked;
}
