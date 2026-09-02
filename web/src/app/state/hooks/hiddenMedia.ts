import { createContext, useCallback, useContext, useMemo } from 'react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { selectAtom } from 'jotai/utils';
import {
  HIDDEN_USER_MEDIA_PREFIX,
  HiddenMediaAction,
  HiddenMediaAtom,
  hiddenRoomMediaKey,
} from '../hiddenMedia';
import { settingsAtom } from '../settings';
import { useSetting } from './settings';
import { useMeteredConnection } from './meteredConnection';

const HiddenMediaAtomContext = createContext<HiddenMediaAtom | null>(null);
export const HiddenMediaProvider = HiddenMediaAtomContext.Provider;

export const useHiddenMediaAtom = (): HiddenMediaAtom => {
  const anAtom = useContext(HiddenMediaAtomContext);

  if (!anAtom) {
    throw new Error('HiddenMediaAtom is not provided!');
  }

  return anAtom;
};

/**
 * Reactive membership check for a single key. Backed by `selectAtom`, so a
 * component only re-renders when *its own* key's hidden status flips — toggling
 * one media item just re-runs the (cheap) `Set.has` selector for the rest and
 * bails out via `Object.is`. Safe to call from inside the timeline hot path.
 */
export const useIsMediaHidden = (key: string): boolean => {
  const hiddenMediaAtom = useHiddenMediaAtom();
  const selector = useMemo(() => (hidden: Set<string>) => hidden.has(key), [key]);
  return useAtomValue(selectAtom(hiddenMediaAtom, selector));
};

export const useSetMediaHidden = (): ((action: HiddenMediaAction) => void) =>
  useSetAtom(useHiddenMediaAtom());

/**
 * Effective media auto-load for a room: the global "Media Auto Load" setting,
 * resolved against the current network, combined with the per-room kill switch
 * (`room:` key). Use this instead of reading the raw setting wherever a room is
 * known — it is what makes the per-room switch actually stop media from being
 * fetched.
 *
 * `unmetered` is the reason this reads the network: it auto-loads on Wi-Fi but
 * not on mobile data. `useMeteredConnection` is a constant `false` off Android,
 * so the mode degrades to `always` there rather than to something surprising.
 * A metered flip mid-session flows out of here exactly like the user toggling
 * the setting, which is what drives the re-gate in Image/VideoContent.
 */
export const useRoomMediaAutoLoad = (roomId: string): boolean => {
  const [mediaAutoLoad] = useSetting(settingsAtom, 'mediaAutoLoad');
  const metered = useMeteredConnection();
  const roomAutoLoadOff = useIsMediaHidden(hiddenRoomMediaKey(roomId));
  const autoLoad = mediaAutoLoad === 'always' || (mediaAutoLoad === 'unmetered' && !metered);
  return autoLoad && !roomAutoLoadOff;
};

/**
 * The user ids currently under the per-user media filter, sorted. Subscribes
 * to the whole hidden-media set — fine for settings UI, but do NOT use this
 * in the timeline hot path (use the per-key `useIsMediaHidden` there).
 */
export const useFilteredMediaUsers = (): string[] => {
  const hiddenMediaAtom = useHiddenMediaAtom();
  const hidden = useAtomValue(hiddenMediaAtom);
  return useMemo(
    () =>
      Array.from(hidden)
        .filter((key) => key.startsWith(HIDDEN_USER_MEDIA_PREFIX))
        .map((key) => key.slice(HIDDEN_USER_MEDIA_PREFIX.length))
        .sort(),
    [hidden]
  );
};

/**
 * Non-reactive snapshot reader. Returns a stable getter that, when called,
 * reads the current hidden-media set from the jotai store WITHOUT subscribing.
 * Used by the timeline/image-viewer to resolve spoiler status at viewer-open
 * time without forcing the timeline to re-render on every toggle.
 */
export const useHiddenMediaSnapshot = (): (() => Set<string>) => {
  const hiddenMediaAtom = useHiddenMediaAtom();
  const store = useStore();
  return useCallback(() => store.get(hiddenMediaAtom), [store, hiddenMediaAtom]);
};
