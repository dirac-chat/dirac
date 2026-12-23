import { useEffect, useRef, useState } from 'react';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import type { SettingsAddress } from './address';
import type { PageId, RoomPageId } from './catalogue';
import { useSettingsPlace } from './useSettingsPlace';

/**
 * Which page shows. An address without one (`asked`) is a phone's menu, over
 * the page last open; a wide window shows that page or the `first`, and names
 * it in the address, so that it stays when the window becomes a phone's width.
 */
export const useShownPage = <Id extends PageId | RoomPageId>(
  address: SettingsAddress,
  asked: Id | undefined,
  first: Id
): { page: Id | undefined; last: Id | undefined } => {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const { replace } = useSettingsPlace();
  const [last, setLast] = useState(asked);
  const page = asked ?? (phone ? undefined : last ?? first);
  useEffect(() => {
    if (page) setLast(page);
  }, [page]);

  const latest = useRef(address);
  latest.current = address;
  const unnamed = asked ? undefined : page;
  useEffect(() => {
    if (unnamed) replace({ ...latest.current, page: unnamed });
  }, [unnamed, replace]);
  return { page, last: page ?? last };
};
