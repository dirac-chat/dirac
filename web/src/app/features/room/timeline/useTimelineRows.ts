import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { useAccount } from '../../../../backend/hooks';
import type { TimelineItem } from '../../../../backend/protocol.gen';
import { useIgnoredUsers } from '../../../hooks/useIgnoredUsers';
import { getCachedMessage } from '../../../plugins/message-cache';
import { useSetting, useTimeZone } from '../../../state/preferences';
import { DividerBoundary, ImageRole, TimelineRow, buildRows, groupImages } from '../timelineRows';

type TimelineRowsOptions = {
  items: ReadonlyArray<TimelineItem>;
  showHidden: boolean;
  inThread: boolean;
  /** Where the "New Messages" line goes (`buildRows`). */
  divider: DividerBoundary | null | undefined;
  /** The `id` of the message being edited. */
  editId: string | undefined;
  hideMembershipEvents: boolean;
  hideNickAvatarEvents: boolean;
};

/** Makes the rows of a timeline out of its list, with pictures in groups if they are to be. */
export const useTimelineRows = ({
  items,
  showHidden,
  inThread,
  divider,
  editId,
  hideMembershipEvents,
  hideNickAvatarEvents,
}: TimelineRowsOptions): TimelineRow[] => {
  const account = useAccount();
  const timeZone = useTimeZone();
  const [pictureRows] = useSetting('pictureRows');
  const ignored = useIgnoredUsers();
  const ignoredUsers = useMemo(() => new Set(ignored), [ignored]);
  const keptDeleted = useCallback(
    (eventId: string) => !!getCachedMessage(account, eventId),
    [account]
  );

  const rows = useMemo(
    () =>
      buildRows(items, {
        showHidden,
        hideMembershipEvents,
        hideNickAvatarEvents,
        keptDeleted,
        divider,
        timeZone,
      }),
    [items, showHidden, hideMembershipEvents, hideNickAvatarEvents, keptDeleted, divider, timeZone]
  );

  // How each picture is shown on the page: what was only worked out moves none.
  const shownRolesRef = useRef<ReadonlyMap<string, ImageRole>>(new Map());
  const grouped = useMemo(
    () =>
      pictureRows === 'separate'
        ? undefined
        : groupImages(rows, {
            editId,
            inThread,
            previousRoles: shownRolesRef.current,
            ignoredUsers,
            timeZone,
          }),
    [pictureRows, rows, editId, inThread, ignoredUsers, timeZone]
  );
  useLayoutEffect(() => {
    if (grouped) shownRolesRef.current = grouped.roles;
  }, [grouped]);

  return grouped?.rows ?? rows;
};
