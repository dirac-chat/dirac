import React, { ReactNode, createContext, useContext, useMemo } from 'react';
import { openExternalUrl } from '../../utils/desktop';
import type { SettingsAddress } from './address';
import type { SettingId } from './catalogue';
import { useSettingsPlace } from './useSettingsPlace';

const HereContext = createContext<SettingsAddress>({});

/** Tells the rows below on which page they stand, for the way back to it. */
export function LinksProvider({ here, children }: { here: SettingsAddress; children: ReactNode }) {
  const { room, page, account, pack } = here;
  const value = useMemo(() => ({ room, page, account, pack }), [room, page, account, pack]);
  return <HereContext.Provider value={value}>{children}</HereContext.Provider>;
}

/**
 * Follows a link of a page to another one, which then offers the way back.
 * `row` is the setting the link stands at.
 */
export const useFollow = (): ((address: SettingsAddress, row?: SettingId) => void) => {
  const here = useContext(HereContext);
  const { follow } = useSettingsPlace();
  return useMemo(() => (address, row) => follow(address, { ...here, at: row }), [here, follow]);
};

/** A page of the web, which opens outside of Dirac. */
export function WebLink({ to, children }: { to: string; children: string }) {
  return (
    <a
      href={to}
      target="_blank"
      rel="noreferrer noopener"
      onClick={(evt) => {
        evt.preventDefault();
        openExternalUrl(to).catch(() => undefined);
      }}
    >
      {children}
    </a>
  );
}
