import { createContext, useCallback, useContext, useMemo } from 'react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { selectAtom } from 'jotai/utils';
import {
  HIDDEN_USER_MEDIA_PREFIX,
  HiddenMediaAction,
  HiddenMediaAtom,
  hiddenRoomMediaKey,
  hiddenUserMediaKey,
} from '../hiddenMedia';
import {
  MEDIA_HIDE_ACTION_LABEL,
  MEDIA_HIDE_REASON_LABEL,
  MediaVisibility,
  mediaHideReasonTooltip,
  resolveMediaVisibility,
} from '../mediaVisibility';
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

// One selector per key, shared by every subscriber. `selectAtom` caches its
// derived atom on the selector's identity, so this makes all tiles that
// watch the same key (every image from one sender watches `user:<id>`, every
// tile with no sender watches '') share one derived atom instead of each
// running its own `Set.has` on every write. Entries are tiny closures and
// the map only grows with distinct keys seen this session.
const membershipSelectors = new Map<string, (hidden: Set<string>) => boolean>();
const membershipSelector = (key: string) => {
  let selector = membershipSelectors.get(key);
  if (!selector) {
    selector = (hidden: Set<string>) => hidden.has(key);
    membershipSelectors.set(key, selector);
  }
  return selector;
};

/**
 * Reactive membership check for a single key. Backed by `selectAtom`, so a
 * component only re-renders when *its own* key's hidden status flips — toggling
 * one media item just re-runs the (cheap) `Set.has` selector for the rest and
 * bails out via `Object.is`. Safe to call from inside the timeline hot path.
 */
export const useIsMediaHidden = (key: string): boolean => {
  const hiddenMediaAtom = useHiddenMediaAtom();
  return useAtomValue(selectAtom(hiddenMediaAtom, membershipSelector(key)));
};

export const useSetMediaHidden = (): ((action: HiddenMediaAction) => void) =>
  useSetAtom(useHiddenMediaAtom());

export type UseMediaVisibilityInput = {
  /** `media:<mxc>` or `url:<url>` — the manual-hide key for this item. */
  hideKey: string;
  /** The matching `revealed:` key. */
  revealKey: string;
  senderId?: string;
  markedAsSpoiler?: boolean;
  spoilerReason?: string;
};

export type UseMediaVisibilityResult = MediaVisibility & {
  /** Raw `hideKey` membership, for surfaces that treat the manual hide separately from the rules. */
  localHidden: boolean;
  /** Chip text for the blur ("Spoiler" / "Filtered" / "Hidden"). */
  label: string | undefined;
  /** Hover text for the chip. */
  tooltip: string | undefined;
  /** Label for `hide()` — "Hide", "Re-hide" or "Unhide" — when it applies. */
  hideLabel: string | undefined;
  /** Tap on the blur: record a rule reveal, or drop a manual hide. */
  reveal: () => void;
  /** Hover ×/menu action: manual hide, re-hide after a rule reveal, or unhide. */
  hide: () => void;
};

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

/**
 * Reactive visibility of one media item plus the two actions on it, resolved
 * through `resolveMediaVisibility` so every surface agrees. Three cheap
 * per-key subscriptions, safe in the timeline hot path.
 */
export const useMediaVisibility = ({
  hideKey,
  revealKey,
  senderId,
  markedAsSpoiler,
  spoilerReason,
}: UseMediaVisibilityInput): UseMediaVisibilityResult => {
  const localHidden = useIsMediaHidden(hideKey);
  const senderFiltered = useIsMediaHidden(senderId ? hiddenUserMediaKey(senderId) : '');
  const revealed = useIsMediaHidden(revealKey);
  const setMediaHidden = useSetMediaHidden();

  const visibility = useMemo(
    () => resolveMediaVisibility({ markedAsSpoiler, senderFiltered, localHidden, revealed }),
    [markedAsSpoiler, senderFiltered, localHidden, revealed]
  );
  const { reason, hideAction } = visibility;

  const reveal = useCallback(() => {
    if (reason === 'hidden') {
      setMediaHidden({ type: 'SHOW', key: hideKey });
      return;
    }
    if (reason !== undefined) {
      setMediaHidden({ type: 'HIDE', key: revealKey });
    }
  }, [reason, hideKey, revealKey, setMediaHidden]);

  const hide = useCallback(() => {
    if (hideAction === 'hide') setMediaHidden({ type: 'HIDE', key: hideKey });
    else if (hideAction === 'rehide') setMediaHidden({ type: 'SHOW', key: revealKey });
    else if (hideAction === 'unhide') setMediaHidden({ type: 'SHOW', key: hideKey });
  }, [hideAction, hideKey, revealKey, setMediaHidden]);

  return useMemo(
    () => ({
      ...visibility,
      localHidden,
      label: reason ? MEDIA_HIDE_REASON_LABEL[reason] : undefined,
      tooltip: mediaHideReasonTooltip(reason, spoilerReason),
      hideLabel: hideAction ? MEDIA_HIDE_ACTION_LABEL[hideAction] : undefined,
      reveal,
      hide,
    }),
    [visibility, localHidden, reason, hideAction, spoilerReason, reveal, hide]
  );
};
