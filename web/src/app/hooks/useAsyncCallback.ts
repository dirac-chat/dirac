import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useAlive } from './useAlive';

export enum AsyncStatus {
  Idle = 'idle',
  Loading = 'loading',
  Success = 'success',
  Error = 'error',
}

export type AsyncIdle = {
  status: AsyncStatus.Idle;
};

/**
 * A call on its way. When the same callback answered before, `previous` is
 * that answer, for a view to keep showing (`data ?? previous`) instead of
 * a loading state while it reads again.
 */
export type AsyncLoading<D = unknown> = {
  status: AsyncStatus.Loading;
  previous?: D;
};

export type AsyncSuccess<D> = {
  status: AsyncStatus.Success;
  data: D;
};

export type AsyncError<E = unknown> = {
  status: AsyncStatus.Error;
  error: E;
};

export type AsyncState<D, E = unknown> =
  | AsyncIdle
  | AsyncLoading<D>
  | AsyncSuccess<D>
  | AsyncError<E>;

/** The last answer a state carries: its data, or what it is reloading. */
export const lastData = <D, E>(state: AsyncState<D, E>): D | undefined => {
  if (state.status === AsyncStatus.Success) return state.data;
  if (state.status === AsyncStatus.Loading) return state.previous;
  return undefined;
};

/**
 * The next state. A call on its way keeps the last answer when `same`: the
 * call is the one that gave it (an answer of another room or account is
 * never kept).
 */
export const nextAsyncState = <D, E>(
  last: AsyncState<D, E>,
  next: AsyncState<D, E>,
  same = true
): AsyncState<D, E> =>
  next.status === AsyncStatus.Loading
    ? { status: AsyncStatus.Loading, previous: same ? lastData(last) : undefined }
    : next;

/**
 * What a call answers with. Its failure is in the state, so a caller that does
 * not wait for it, as a button, leaves no uncaught error behind.
 */
const reported = <T>(answer: Promise<T>): Promise<T> => {
  answer.catch(() => undefined);
  return answer;
};

export type AsyncCallback<TArgs extends unknown[], TData> = (...args: TArgs) => Promise<TData>;

export const useAsync = <TData, TError, TArgs extends unknown[]>(
  asyncCallback: AsyncCallback<TArgs, TData>,
  onStateChange: (state: AsyncState<TData, TError>) => void
): AsyncCallback<TArgs, TData> => {
  const alive = useAlive();

  // Tracks the request number.
  // If two or more requests are made subsequently
  // we will throw all old request's response after they resolved.
  const reqNumberRef = useRef(0);

  const call: AsyncCallback<TArgs, TData> = useCallback(
    async (...args) => {
      queueMicrotask(() => {
        // Warning: flushSync was called from inside a lifecycle method.
        // React cannot flush when React is already rendering.
        // Consider moving this call to a scheduler task or micro task.
        flushSync(() => {
          // flushSync because
          // https://github.com/facebook/react/issues/26713#issuecomment-1872085134
          onStateChange({
            status: AsyncStatus.Loading,
          });
        });
      });

      reqNumberRef.current += 1;

      const currentReqNumber = reqNumberRef.current;
      try {
        const data = await asyncCallback(...args);
        if (currentReqNumber !== reqNumberRef.current) {
          throw new Error('AsyncCallbackHook: Request replaced!');
        }
        if (alive()) {
          queueMicrotask(() => {
            onStateChange({
              status: AsyncStatus.Success,
              data,
            });
          });
        }
        return data;
      } catch (e) {
        if (currentReqNumber !== reqNumberRef.current) {
          throw new Error('AsyncCallbackHook: Request replaced!');
        }

        if (alive()) {
          queueMicrotask(() => {
            onStateChange({
              status: AsyncStatus.Error,
              error: e as TError,
            });
          });
        }
        throw e;
      }
    },
    [asyncCallback, alive, onStateChange]
  );

  return useCallback((...args) => reported(call(...args)), [call]);
};

export const useAsyncCallback = <TData, TError, TArgs extends unknown[]>(
  asyncCallback: AsyncCallback<TArgs, TData>
): [AsyncState<TData, TError>, AsyncCallback<TArgs, TData>] => {
  const [state, setState] = useState<AsyncState<TData, TError>>({
    status: AsyncStatus.Idle,
  });
  // Which callback gave the last answer: a new one (another room, another
  // account) starts without it.
  const answeredBy = useRef<AsyncCallback<TArgs, TData>>(undefined);
  const keepPrevious = useCallback(
    (next: AsyncState<TData, TError>) => {
      const same = answeredBy.current === asyncCallback;
      if (next.status === AsyncStatus.Success) answeredBy.current = asyncCallback;
      setState((last) => nextAsyncState(last, next, same));
    },
    [asyncCallback]
  );

  const callback = useAsync(asyncCallback, keepPrevious);

  return [state, callback];
};

export const useAsyncCallbackValue = <TData, TError>(
  asyncCallback: AsyncCallback<[], TData>
): [AsyncState<TData, TError>, AsyncCallback<[], TData>] => {
  const [state, load] = useAsyncCallback<TData, TError, []>(asyncCallback);

  useEffect(() => {
    // The state already carries the error; the rejection has no other consumer.
    load().catch(() => undefined);
  }, [load]);

  return [state, load];
};
