import { useCallback, useMemo, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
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
        const depth = entryOf(at.state)?.depth ?? 0;
        const next = replace ? entryOf(at.state) : { ...entry, depth: depth + 1 };
        // The account the entry was made for goes on with it (`switchState`).
        navigate(withSettings(at, address), { replace, state: { ...at.state, [ENTRY]: next } });
      });
    // The settings' own entries of this tab, when the page under them is in
    // its history too: going back over them all returns to it as it was.
    const ownEntries = () => {
      const depth = entryOf(latest.current.state)?.depth ?? 0;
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
        const own = ownEntries();
        if (own > 0) {
          // Once the router has seen where the step led.
          if (goOn) window.addEventListener('popstate', () => setTimeout(goOn), { once: true });
          navigate(-steps(own));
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
        if (entryOf(at.state)?.linked) navigate(-1);
        else if (from) go(from, { replace: true });
      },
      toMenu: () => {
        const at = latest.current;
        const { room, account } = settingsAddress(at.search) ?? {};
        if (entryOf(at.state)?.overMenu) navigate(-1);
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
