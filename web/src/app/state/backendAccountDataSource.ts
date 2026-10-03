import { AccountDataSource } from './accountDataMirror';

/** What the source needs of a value stream's store (`ValueStore` in the replica). */
export type ValueSource<T> = {
  get: () => T | undefined;
  subscribe: (listener: () => void) => () => void;
};

type BackendAccountDataSourceProps = {
  /**
   * One `accountData` stream per event type the mirror reads, each opened
   * with `afterSync: true`.
   */
  data: Record<string, ValueSource<unknown>>;
  /** `account.setData`. */
  setData: (type: string, content: unknown) => Promise<void>;
};

/**
 * An `AccountDataSource` on the backend's streams.
 *
 * What the device stored can lag the previous run's writes until the first
 * sync response of this run has been applied. The streams are opened with
 * `afterSync`, so the backend holds each one's first value back until then
 * and reads it from the store only once that response is in it. The gate
 * therefore opens when every stream has sent its first value, `null` (no such
 * event on the account) included. `session.roomListLoaded` cannot stand in
 * for this: the room list reports itself loaded from the previous run's store
 * before any sync.
 */
export const backendAccountDataSource = ({
  data,
  setData,
}: BackendAccountDataSourceProps): AccountDataSource => {
  const isReady = () => Object.values(data).every((store) => store.get() !== undefined);

  return {
    // `null` is the stream's "no such event"; `undefined` that it has not
    // sent anything yet. Neither is content.
    get: (type) => data[type]?.get() ?? undefined,
    set: setData,
    ready: isReady,
    subscribe: (listener) => {
      const stops = Object.entries(data).map(([type, store]) =>
        store.subscribe(() => listener(type))
      );
      return () => stops.forEach((stop) => stop());
    },
  };
};
