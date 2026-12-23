import { useCallback, useMemo, useRef } from 'react';
import { Location, useLocation, useNavigate } from 'react-router-dom';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';
import { SettingsAddress, settingsAddress, withSettings, withoutSettings } from './address';

/** What a history entry of the settings knows of the ones before it. */
type SettingsEntry = {
  /** How many entries of this tab in a row are the settings', this one included. */
  depth: number;
  /** The one before it is the menu this page was chosen from (a phone's). */
  overMenu?: boolean;
  /** The one before it is the page whose link led here. */
  linked?: boolean;
};

const ENTRY = 'settingsEntry';

const entryOf = (state: unknown): SettingsEntry | undefined =>
  (state as Record<string, SettingsEntry | undefined> | null)?.[ENTRY];

/**
 * The entry this tab is at. It can be `ahead` of `drawn`, the page still on the
 * screen: on a slow device a button is pressed again before the first press
 * shows.
 */
const entryNow = (drawn: Location): { ahead: boolean; entry?: SettingsEntry } => {
  // The entry a tab starts with has no key, which the router calls this.
  const {
    idx,
    key = 'default',
    usr,
  } = (window.history.state ?? {}) as { idx?: unknown; key?: unknown; usr?: unknown };
  const ahead = typeof idx === 'number' && key !== drawn.key;
  return { ahead, entry: entryOf(ahead ? usr : drawn.state) };
};

// A step back lands later. A press that comes again until then is the same one.
let steppingBack = false;
// A browser that does not take the step must not hold up the settings for good.
const LOST_STEP_MS = 1000;

/** Takes `step`, one back through the history, and then goes on once it led somewhere. */
const takeStepBack = (step: () => void, goOn?: () => void): void => {
  if (steppingBack) return;
  steppingBack = true;
  let lost: number;
  const landed = () => {
    window.clearTimeout(lost);
    steppingBack = false;
    // Once the router has seen where the step led.
    if (goOn) setTimeout(goOn);
  };
  lost = window.setTimeout(() => {
    window.removeEventListener('popstate', landed);
    steppingBack = false;
  }, LOST_STEP_MS);
  window.addEventListener('popstate', landed, { once: true });
  step();
};

/** What of the settings the address shows, if it shows them. */
export const useSettingsAddress = (): SettingsAddress | undefined => {
  const { search } = useLocation();
  return useMemo(() => settingsAddress(search), [search]);
};

export type SettingsPlaceControl = {
  /** Opens a page over what shows now, as a step that Back undoes. */
  open: (address?: SettingsAddress) => void;
  /** Another page in the place of this one: Back leaves the settings. */
  replace: (address: SettingsAddress) => void;
  /** A page chosen from a phone's menu, which Back returns to. */
  openFromMenu: (address: SettingsAddress) => void;
  /** Follows a link of the page at `from`, with the way back to it. */
  follow: (address: SettingsAddress, from: SettingsAddress) => void;
  /** Back to the page whose link led here. */
  goBack: () => void;
  /** From a page to the phone's menu. */
  toMenu: () => void;
  /** One step back, as the system's Back goes: out of them from the first page opened. */
  stepBack: () => void;
  /** Leaves the settings for the page under them, however many were opened. */
  close: () => void;
  /** Leaves them the same way and then goes on: Back from there leads to that page. */
  closeThen: (goOn: () => void) => void;
};

/**
 * Moves through the settings by their address. A dialog or a menu that is
 * open over the page gives up its own history entry first.
 */
export const useSettingsPlace = (): SettingsPlaceControl => {
  const navigate = useNavigate();
  const location = useLocation();
  // Read when something is done, not when it was rendered: a menu closing
  // first can have moved the history since.
  const latest = useRef(location);
  latest.current = location;

  return useMemo(() => {
    const go = (
      address: SettingsAddress,
      { replace, ...entry }: Omit<SettingsEntry, 'depth'> & { replace?: boolean } = {}
    ) =>
      navigateAfterModalHistory(() => {
        const at = latest.current;
        const now = entryNow(at);
        // They are being left, or were: a page that names itself in the address
        // only now would take the place of the one under them.
        if (replace && (steppingBack || (now.ahead && !now.entry))) return;
        // Pressed again, or something else, before the page opened shows: that
        // one's entry is used, or leaving would lead back to it.
        const instead = replace || (now.ahead && !!now.entry);
        const next = instead ? now.entry : { ...entry, depth: (now.entry?.depth ?? 0) + 1 };
        // The account the entry was made for goes on with it (`switchState`).
        navigate(withSettings(at, address), {
          replace: instead,
          state: { ...at.state, [ENTRY]: next },
        });
      });
    // The settings' own entries of this tab, when the page under them is in
    // its history too: going back over them all returns to it as it was.
    const ownEntries = (depth = 0) => {
      const { idx } = (window.history.state ?? {}) as { idx?: unknown };
      return typeof idx === 'number' && idx >= depth ? depth : 0;
    };
    const leave = (steps: (own: number) => number, goOn?: () => void) =>
      navigateAfterModalHistory(() => {
        const at = latest.current;
        if (!settingsAddress(at.search)) {
          goOn?.();
          return;
        }
        const { ahead, entry } = entryNow(at);
        // They were left already, which does not show yet.
        if (ahead && !entry) return;
        const own = ownEntries(entry?.depth);
        if (own > 0) {
          takeStepBack(() => navigate(-steps(own)), goOn);
          return;
        }
        navigate(withoutSettings(at), {
          replace: true,
          state: { ...at.state, [ENTRY]: undefined },
        });
        goOn?.();
      });
    return {
      open: (address = {}) => go(address),
      replace: (address) => go(address, { replace: true }),
      openFromMenu: (address) => go(address, { overMenu: true }),
      follow: (address, from) => go({ ...address, from }, { linked: true }),
      goBack: () => {
        const at = latest.current;
        const from = settingsAddress(at.search)?.from;
        const { ahead, entry } = entryNow(at);
        if (ahead) return;
        if (entry?.linked) takeStepBack(() => navigate(-1));
        else if (from) go(from, { replace: true });
      },
      toMenu: () => {
        const at = latest.current;
        const { room, account } = settingsAddress(at.search) ?? {};
        const { ahead, entry } = entryNow(at);
        if (ahead) return;
        if (entry?.overMenu) takeStepBack(() => navigate(-1));
        else go({ room, account }, { replace: true });
      },
      stepBack: () => leave(() => 1),
      close: () => leave((own) => own),
      closeThen: (goOn) => leave((own) => own, goOn),
    };
  }, [navigate]);
};

/** Opens a page of the settings from anywhere in the client. */
export const useOpenSettings = (): ((address?: SettingsAddress) => void) => {
  const { open } = useSettingsPlace();
  return useCallback((address?: SettingsAddress) => open(address), [open]);
};
