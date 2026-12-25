import React, {
  ChangeEventHandler,
  KeyboardEventHandler,
  MouseEventHandler,
  PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Avatar,
  Badge,
  Box,
  Chip,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  MenuItem,
  RectCords,
  Scroll,
  Spinner,
  Text,
  Tooltip,
  TooltipProvider,
  config,
  toRem,
} from 'folds';
import { useVirtualizer } from '@tanstack/react-virtual';
import classNames from 'classnames';

import * as css from './MembersDrawer.css';
import { Announced } from '../../components/Announced';
import { UseStateProvider } from '../../components/UseStateProvider';
import { UseAsyncSearchOptions, useAsyncSearch } from '../../hooks/useAsyncSearch';
import { useDebounce } from '../../hooks/useDebounce';
import { TypingIndicator } from '../../components/typing-indicator';
import { useSetting } from '../../state/preferences';
import { millify } from '../../plugins/millify';
import { ScrollTopContainer } from '../../components/scroll-top-container';
import { UserAvatar } from '../../components/user-avatar';
import { NameOverId } from '../../components/user-id';
import { IPowerLevels } from '../../hooks/usePowerLevels';
import { MembershipFilterMenu } from '../../components/MembershipFilterMenu';
import { MemberSortMenu } from '../../components/MemberSortMenu';
import { useOpenPersonCard, useOpenedPersonCard } from '../../state/personCard';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { TouchReach } from '../../styles/TouchReach.css';
import { PopOut } from '../../components/popout';
import { useTypingUsers } from '../../hooks/useTypingUsers';
import { useAccount } from '../../../backend/hooks';
import { Member, RoomDetails } from '../../../backend/protocol.gen';
import { useDepartedMembers } from '../../hooks/useDepartedMembers';
import { memberName, useMembers, useMembersKnown } from '../../hooks/useMembers';
import { usePrivilegedCreators, useRoomDetails } from '../../hooks/useRoomDetails';
import { useRoomSummary } from '../../hooks/useRooms';
import { useGetPowerTag } from '../../hooks/usePowerTags';
import { WithPresence } from '../../components/presence-dot';
import {
  Presence,
  useOwnPresence,
  usePresenceLabel,
  useRoomPresence,
} from '../../hooks/useUserPresence';
import { presenceForGrouping } from '../../hooks/presenceState';
import {
  MEMBER_FILTERS,
  MEMBER_ORDERS,
  isMemberListHeader,
  memberGroup,
  memberListItems,
  memberSearchStrings,
  presenceSplitsMembers,
} from './memberList';
import { RowStart, rowsMoved } from './steadyRows';

const FILTER_NAMES = MEMBER_FILTERS.map((filter) => filter.name);
const ORDER_NAMES = MEMBER_ORDERS.map((order) => order.name);
const NO_POWER_LEVELS: IPowerLevels = {};
const NOBODY: readonly string[] = [];
/** How long after the last scroll the list keeps its groups. */
const HOLD_AFTER_SCROLL = 1000;

type MemberDrawerHeaderProps = {
  joinedCount?: number;
  onClose: () => void;
};
const countLabelOf = (joinedCount?: number) =>
  joinedCount ? `${millify(joinedCount)} Members` : 'Members';
function MemberDrawerHeader({ joinedCount, onClose }: MemberDrawerHeaderProps) {
  const label = joinedCount ? `${millify(joinedCount)} Members` : 'Members';
  return (
    <Header className={css.MembersDrawerHeader} variant="Background" size="600">
      <Box grow="Yes" alignItems="Center" gap="200">
        <Box grow="Yes" alignItems="Center" gap="200">
          <Text as="h2" title={joinedCount ? `${joinedCount} Members` : label} size="H5" truncate>
            {label}
          </Text>
        </Box>
        <Box shrink="No" alignItems="Center">
          <TooltipProvider
            position="Bottom"
            align="End"
            offset={4}
            tooltip={
              <Tooltip>
                <Text>Close</Text>
              </Tooltip>
            }
          >
            {(triggerRef) => (
              <IconButton
                ref={triggerRef}
                variant="Background"
                onClick={onClose}
                aria-label="Close members"
              >
                <Icon src={Icons.Cross} />
              </IconButton>
            )}
          </TooltipProvider>
        </Box>
      </Box>
    </Header>
  );
}

type MemberItemProps = {
  member: Member;
  /** `undefined` while nothing is known of it, which is not offline. */
  presence?: Presence;
  onClick: MouseEventHandler<HTMLButtonElement>;
  pressed?: boolean;
  typing?: boolean;
};
function MemberItem({ member, presence, onClick, pressed, typing }: MemberItemProps) {
  const name = memberName(member, member.userId);
  const offline = presence === Presence.Offline;
  const presenceLabel = usePresenceLabel();
  // What the badges show, beside the name and not in it.
  const description = [presence && presenceLabel[presence], typing && 'Typing'].filter(Boolean);

  return (
    <MenuItem
      style={{ padding: `0 ${config.space.S200}`, opacity: offline ? 0.62 : undefined }}
      aria-pressed={pressed}
      aria-description={description.join(', ') || undefined}
      data-user-id={member.userId}
      variant="Background"
      radii="400"
      onClick={onClick}
      before={
        // The dot is told in the row's description, beside the name and not in it.
        <span aria-hidden style={{ display: 'contents' }}>
          <WithPresence presence={offline ? undefined : presence} size="Small" behind="Background">
            <Avatar size="200">
              <UserAvatar
                userId={member.userId}
                src={member.avatarUrl}
                alt={name}
                renderFallback={() => <Icon size="50" src={Icons.User} filled />}
              />
            </Avatar>
          </WithPresence>
        </span>
      }
      after={
        typing && (
          <Badge size="300" variant="Secondary" fill="Soft" radii="Pill" outlined>
            <TypingIndicator size="300" />
          </Badge>
        )
      }
    >
      <NameOverId name={name} userId={member.userId} shared={member.nameAmbiguous} />
    </MenuItem>
  );
}

const SEARCH_OPTIONS: UseAsyncSearchOptions = {
  matchOptions: {
    contain: true,
  },
};

/**
 * The accounts whose homeserver said of someone that they are offline, and so
 * keeps presence: a list opened again is laid out as it was.
 */
const KEEPS_PRESENCE = new Set<string>();

type MembersDrawerProps = {
  roomId: string;
  onClose: () => void;
  /** Takes the width it is given instead of the width of a side panel. */
  fill?: boolean;
  /**
   * Beside the room, under the room's header (which has the search bar and
   * the members button): the list has no title of its own, and shows its
   * member count where its name field was, and the field behind a magnifier.
   */
  underRoomHeader?: boolean;
};
function MemberList({
  roomId,
  details,
  countLabel,
}: {
  roomId: string;
  details?: RoomDetails;
  /** Shown in place of the name field until the magnifier asks for it. */
  countLabel?: string;
}) {
  const members = useMembers(roomId);
  const typing = useTypingUsers(roomId);
  const scrollRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [findingMember, setFindingMember] = useState(false);
  const scrollTopAnchorRef = useRef<HTMLDivElement>(null);

  const powerLevels = (details?.powerLevels as IPowerLevels | undefined) ?? NO_POWER_LEVELS;
  const creators = usePrivilegedCreators(details);
  const getPowerTag = useGetPowerTag(roomId, creators, powerLevels);

  const membersKnown = useMembersKnown(roomId);
  const fetchingMembers = !details?.membersLoaded || (!membersKnown && members.length === 0);
  const openPersonCard = useOpenPersonCard();
  const openedUserId = useOpenedPersonCard()?.userId;

  const [orderIndex, setOrderIndex] = useSetting('memberSort');
  const [filterIndex, setFilterIndex] = useState(0);
  const filter = MEMBER_FILTERS[filterIndex] ?? MEMBER_FILTERS[0];
  const order = MEMBER_ORDERS[orderIndex] ?? MEMBER_ORDERS[0];
  const departed = useDepartedMembers(roomId, !!filter.departed);

  const sortedMembers = useMemo(
    () => members.filter(filter.matches).sort(order.compare),
    [members, filter, order]
  );

  const [result, search, resetSearch] = useAsyncSearch(
    sortedMembers,
    memberSearchStrings,
    SEARCH_OPTIONS
  );

  // Presence is asked about while the list shows: the rows in view first,
  // then every other joined member.
  const [inView, setInView] = useState<readonly string[]>(NOBODY);
  const presence = useRoomPresence(roomId, inView);
  const ownPresence = useOwnPresence();
  const ownUserId = useAccount();
  // As before, members are grouped by presence only in the list of joined
  // members.
  const [showPresence] = useSetting('whoIsOnline');
  // While the pointer is over the list, or it scrolled a moment ago, rows
  // keep their groups: a change of presence shows in the row's badge, and
  // moves the row once the list is let go.
  const [held, setHeld] = useState(false);
  const pointerInside = useRef(false);
  const pointerY = useRef<number>(undefined);
  const scrolledAt = useRef(0);
  const releaseTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const releaseSoon = useCallback(() => {
    clearTimeout(releaseTimer.current);
    releaseTimer.current = setTimeout(() => {
      if (!pointerInside.current && Date.now() - scrolledAt.current >= HOLD_AFTER_SCROLL) {
        setHeld(false);
      }
    }, HOLD_AFTER_SCROLL);
  }, []);
  useEffect(() => () => clearTimeout(releaseTimer.current), []);
  const listHandlers = useMemo(
    () => ({
      onPointerEnter: () => {
        pointerInside.current = true;
        setHeld(true);
      },
      onPointerMove: (evt: PointerEvent) => {
        // A finger is only there while it presses or scrolls.
        pointerY.current = evt.pointerType === 'touch' ? undefined : evt.clientY;
      },
      onPointerLeave: () => {
        pointerY.current = undefined;
        pointerInside.current = false;
        releaseSoon();
      },
      onScroll: () => {
        scrolledAt.current = Date.now();
        setHeld(true);
        releaseSoon();
      },
    }),
    [releaseSoon]
  );
  const lastGrouped = useRef<typeof presence | undefined>(undefined);
  const grouping = presenceForGrouping(presence, held, lastGrouped.current);
  useEffect(() => {
    lastGrouped.current = grouping;
  }, [grouping]);
  // Whether the list stands apart those who are offline, from when the
  // homeserver first said so of someone until it turns out to keep none.
  const hasSplit = useRef(false);
  const keepsNone = ownPresence?.disabled === true;
  const split =
    !keepsNone &&
    presenceSplitsMembers(
      grouping,
      inView,
      ownUserId,
      hasSplit.current,
      KEEPS_PRESENCE.has(ownUserId)
    );
  useEffect(() => {
    hasSplit.current = split;
    if (split) KEEPS_PRESENCE.add(ownUserId);
    else if (keepsNone) KEEPS_PRESENCE.delete(ownUserId);
  }, [split, keepsNone, ownUserId]);
  const groupOf = useMemo(
    () =>
      split && showPresence && filter === MEMBER_FILTERS[0]
        ? (userId: string) => memberGroup(grouping.get(userId))
        : undefined,
    [split, showPresence, filter, grouping]
  );

  const shownMembers = result ? result.items : sortedMembers;
  const listItems = useMemo(
    () => memberListItems(shownMembers, creators, getPowerTag, groupOf, order.compare),
    [shownMembers, creators, getPowerTag, groupOf, order]
  );

  const indexOfUser = useCallback(
    (userId: string) =>
      listItems.findIndex((item) => !isMemberListHeader(item) && item.userId === userId),
    [listItems]
  );
  const [zoom] = useSetting('zoom');
  const virtualizer = useVirtualizer({
    count: listItems.length,
    getScrollElement: () => scrollRef.current,
    // As they are measured: a guess that is off moves those below it.
    estimateSize: (index) => {
      let height = 40;
      if (isMemberListHeader(listItems[index])) height = index === 0 ? 32 : 44;
      return (height * zoom) / 100;
    },
    overscan: 10,
    getItemKey: useCallback(
      (index: number) => {
        const item = listItems[index];
        return !item || isMemberListHeader(item) ? index : item.userId;
      },
      [listItems]
    ),
  });
  const virtualItems = virtualizer.getVirtualItems();

  // Somebody who joins, leaves or gets a new name or role above what one
  // looks at moves nobody there: a press would reach the next person. What
  // the user picks themselves (a filter, an order, a name) shows as it is.
  const picked = JSON.stringify([filterIndex, orderIndex, result?.query]);
  const shownRows = useRef<{
    picked: string;
    items: typeof listItems;
    rows: (RowStart & { end: number })[];
  }>(undefined);
  useLayoutEffect(() => {
    const before = shownRows.current;
    const scroller = scrollRef.current;
    const list = rowsRef.current;
    if (
      before &&
      before.items !== listItems &&
      before.picked === picked &&
      scroller &&
      list &&
      (pointerY.current !== undefined || scroller.scrollTop > 0)
    ) {
      const looksAt = pointerY.current ?? scroller.getBoundingClientRect().top;
      const down = looksAt - list.getBoundingClientRect().top;
      // Above the rows are the list's own buttons, which stay as well.
      const at = down < 0 ? -1 : before.rows.findIndex(({ end }) => end > down);
      const moved = rowsMoved(
        before.rows,
        at,
        (key) => virtualizer.measurementsCache[indexOfUser(key)]?.start
      );
      if (at >= 0 && moved !== 0) scroller.scrollTop += moved;
    }
    const rows = virtualItems.flatMap(({ index, start, end }) => {
      const item = listItems[index];
      return item && !isMemberListHeader(item) ? [{ key: item.userId, start, end }] : [];
    });
    shownRows.current = { picked, items: listItems, rows };
  });
  // The rows on screen, not the ones rendered beyond it: the backend asks
  // about each row in view every second or so, as far as its pace allows.
  const { range } = virtualizer;
  const inViewKey = virtualItems
    .filter((vItem) => !range || (vItem.index >= range.startIndex && vItem.index <= range.endIndex))
    .map((vItem) => listItems[vItem.index])
    .flatMap((item) => (item && !isMemberListHeader(item) ? [item.userId] : []))
    .join('\n');
  useEffect(() => {
    setInView(inViewKey ? inViewKey.split('\n') : NOBODY);
  }, [inViewKey]);

  const handleSearchChange: ChangeEventHandler<HTMLInputElement> = useDebounce(
    useCallback(
      (evt) => {
        if (evt.target.value) search(evt.target.value);
        else resetSearch();
      },
      [search, resetSearch]
    ),
    { wait: 200 }
  );

  // A profile closed gives the focus back to its row. With the row gone, as of
  // somebody just banned, the one that took its place gets it.
  const openedRow = useRef<{ userId: string; index: number }>(undefined);
  useLayoutEffect(() => {
    if (openedUserId) return;
    const opened = openedRow.current;
    openedRow.current = undefined;
    if (!opened || document.activeElement !== document.body) return;
    if (indexOfUser(opened.userId) >= 0) return;
    const rows = Array.from(
      rowsRef.current?.querySelectorAll<HTMLElement>('[data-index] > button') ?? []
    ).map((button) => ({ button, index: Number(button.parentElement?.dataset.index) }));
    rows.sort((a, b) => a.index - b.index);
    const next = rows.find(({ index }) => index >= opened.index) ?? rows[rows.length - 1];
    next?.button.focus({ preventScroll: true });
  }, [openedUserId, indexOfUser]);

  // The name field gives its place back to the member count, whose button
  // takes the focus.
  const findRef = useRef<HTMLButtonElement>(null);
  const closing = useRef(false);
  const stopFinding = () => {
    // What was typed last may still be on its way to the search.
    if (searchInputRef.current) searchInputRef.current.value = '';
    resetSearch();
    closing.current = true;
    setFindingMember(false);
  };
  useLayoutEffect(() => {
    if (findingMember || !closing.current) return;
    closing.current = false;
    findRef.current?.focus({ preventScroll: true });
  }, [findingMember]);
  const handleFindKeyDown: KeyboardEventHandler = (evt) => {
    if (countLabel === undefined || evt.key !== 'Escape' || evt.nativeEvent.isComposing) return;
    // The room is not read for it, and its composer does not take the focus.
    evt.stopPropagation();
    stopFinding();
  };

  const handleMemberClick: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const btn = evt.currentTarget as HTMLButtonElement;
    const userId = btn.getAttribute('data-user-id');
    if (!userId) return;
    openedRow.current = { userId, index: indexOfUser(userId) };
    openPersonCard(roomId, userId, btn.getBoundingClientRect(), 'Left');
  };

  return (
    <Box className={css.MemberDrawerContentBase} grow="Yes">
      <Scroll
        ref={scrollRef}
        variant="Background"
        size="300"
        visibility="Hover"
        hideTrack
        {...listHandlers}
      >
        <Box className={css.MemberDrawerContent} direction="Column" gap="200">
          <Box ref={scrollTopAnchorRef} className={css.DrawerGroup} direction="Column" gap="200">
            {countLabel !== undefined && !findingMember ? (
              // The column's heading: the controls below it are smaller.
              <Box
                alignItems="Center"
                gap="100"
                style={{ minHeight: toRem(36), paddingLeft: config.space.S200 }}
              >
                <Box shrink="Yes" style={{ minWidth: 0 }}>
                  <Text as="h2" size="H5" truncate>
                    {countLabel}
                  </Text>
                </Box>
                <IconButton
                  ref={findRef}
                  className={TouchReach}
                  size="300"
                  radii="300"
                  variant="Background"
                  aria-label="Find a member"
                  onClick={() => setFindingMember(true)}
                >
                  <Icon size="100" src={Icons.Search} />
                </IconButton>
              </Box>
            ) : (
              <Box direction="Column" gap="100">
                <Input
                  ref={searchInputRef}
                  // eslint-disable-next-line jsx-a11y/no-autofocus
                  autoFocus={countLabel !== undefined}
                  id="members-drawer-search"
                  name="members-drawer-search"
                  onChange={handleSearchChange}
                  onKeyDown={handleFindKeyDown}
                  style={{ paddingRight: config.space.S200 }}
                  placeholder="Type name..."
                  variant="Surface"
                  size="400"
                  radii="400"
                  before={<Icon size="50" src={Icons.Search} />}
                  after={
                    (countLabel !== undefined || result) && (
                      <Announced>
                        {countLabel !== undefined && !result ? (
                          <IconButton
                            size="300"
                            radii="300"
                            variant="Surface"
                            aria-label="Show the member count"
                            onClick={stopFinding}
                          >
                            <Icon size="50" src={Icons.Cross} />
                          </IconButton>
                        ) : (
                          result && (
                            <Chip
                              variant={result.items.length > 0 ? 'Success' : 'Critical'}
                              size="400"
                              radii="Pill"
                              className={
                                css.MembersFound[result.items.length > 0 ? 'Success' : 'Critical']
                              }
                              onClick={() => {
                                if (searchInputRef.current) {
                                  searchInputRef.current.value = '';
                                  searchInputRef.current.focus();
                                }
                                resetSearch();
                              }}
                              after={<Icon size="50" src={Icons.Cross} />}
                            >
                              <Text size="B300">{`${result.items.length || 'No'} ${
                                result.items.length === 1 ? 'Result' : 'Results'
                              }`}</Text>
                            </Chip>
                          )
                        )}
                      </Announced>
                    )
                  }
                />
              </Box>
            )}
            <Box
              alignItems="Center"
              justifyContent="SpaceBetween"
              gap="200"
              // Under the member count when it heads the column; above the
              // name field otherwise, as before.
              style={{ order: countLabel === undefined ? -1 : 0 }}
            >
              <UseStateProvider initial={undefined}>
                {(anchor: RectCords | undefined, setAnchor) => (
                  <PopOut
                    anchor={anchor}
                    position="Bottom"
                    align="Start"
                    offset={4}
                    content={
                      <MembershipFilterMenu
                        names={FILTER_NAMES}
                        selected={filterIndex}
                        onSelect={setFilterIndex}
                        requestClose={() => setAnchor(undefined)}
                      />
                    }
                  >
                    <Chip
                      className={TouchReach}
                      onClick={
                        ((evt) =>
                          setAnchor(
                            evt.currentTarget.getBoundingClientRect()
                          )) as MouseEventHandler<HTMLButtonElement>
                      }
                      variant="Background"
                      size="400"
                      radii="300"
                      aria-label={`Filter: ${filter.name}`}
                      aria-expanded={!!anchor}
                      before={<Icon src={Icons.Filter} size="50" />}
                    >
                      <Text size="T200">{filter.name}</Text>
                    </Chip>
                  </PopOut>
                )}
              </UseStateProvider>
              <UseStateProvider initial={undefined}>
                {(anchor: RectCords | undefined, setAnchor) => (
                  <PopOut
                    anchor={anchor}
                    position="Bottom"
                    align="End"
                    offset={4}
                    content={
                      <MemberSortMenu
                        names={ORDER_NAMES}
                        selected={orderIndex}
                        onSelect={setOrderIndex}
                        requestClose={() => setAnchor(undefined)}
                      />
                    }
                  >
                    <Chip
                      className={TouchReach}
                      onClick={
                        ((evt) =>
                          setAnchor(
                            evt.currentTarget.getBoundingClientRect()
                          )) as MouseEventHandler<HTMLButtonElement>
                      }
                      variant="Background"
                      size="400"
                      radii="300"
                      aria-label={`Sort: ${order.name}`}
                      aria-expanded={!!anchor}
                      after={<Icon src={Icons.Sort} size="50" />}
                    >
                      <Text size="T200">{order.name}</Text>
                    </Chip>
                  </PopOut>
                )}
              </UseStateProvider>
            </Box>
          </Box>

          <ScrollTopContainer scrollRef={scrollRef} anchorRef={scrollTopAnchorRef}>
            <IconButton
              onClick={() => virtualizer.scrollToOffset(0)}
              variant="Surface"
              radii="Pill"
              outlined
              size="300"
              aria-label="Scroll to Top"
            >
              <Icon src={Icons.ChevronTop} size="300" />
            </IconButton>
          </ScrollTopContainer>

          {!fetchingMembers && !departed.state && !result && listItems.length === 0 && (
            <Text style={{ padding: config.space.S300 }} align="Center">
              {`No "${filter.name}" Members`}
            </Text>
          )}

          <Box className={css.MembersGroup} direction="Column" gap="100">
            <div
              ref={rowsRef}
              style={{
                position: 'relative',
                height: virtualizer.getTotalSize(),
              }}
            >
              {virtualItems.map((vItem) => {
                const item = listItems[vItem.index];
                if (isMemberListHeader(item)) {
                  return (
                    <Text
                      as="h3"
                      style={{
                        transform: `translateY(${vItem.start}px)`,
                      }}
                      data-index={vItem.index}
                      ref={virtualizer.measureElement}
                      key={`${roomId}-${vItem.index}`}
                      className={classNames(css.MembersGroupLabel, css.DrawerVirtualItem)}
                      size="L400"
                    >
                      {`${item.name} — ${item.count}`}
                    </Text>
                  );
                }

                return (
                  <div
                    style={{
                      transform: `translateY(${vItem.start}px)`,
                    }}
                    className={css.DrawerVirtualItem}
                    data-index={vItem.index}
                    key={`${roomId}-${item.userId}`}
                    ref={virtualizer.measureElement}
                  >
                    <MemberItem
                      member={item}
                      presence={presence.get(item.userId)}
                      onClick={handleMemberClick}
                      pressed={openedUserId === item.userId}
                      typing={typing.includes(item.userId)}
                    />
                  </div>
                );
              })}
            </div>
          </Box>

          {(fetchingMembers || departed.state === 'loading') && (
            <Box justifyContent="Center">
              <Spinner />
            </Box>
          )}
          {departed.state === 'failed' && (
            <Box justifyContent="Center">
              <Chip variant="Background" radii="300" onClick={departed.retry}>
                <Text size="T200">Could not load more. Try again</Text>
              </Chip>
            </Box>
          )}
        </Box>
      </Scroll>
    </Box>
  );
}

/**
 * The members of a room under their power tags. It opens its own streams,
 * so membership and power level changes re-render the list and not the
 * room beside it.
 */
export function MembersDrawer({ roomId, onClose, fill, underRoomHeader }: MembersDrawerProps) {
  const summary = useRoomSummary(roomId);
  const details = useRoomDetails(roomId);
  const joinedCount = details?.summary.joinedCount || summary?.joinedCount;

  return (
    <Box
      className={classNames(
        { [css.MembersDrawer]: !fill },
        ContainerColor({ variant: 'Background' })
      )}
      shrink="No"
      grow={fill ? 'Yes' : undefined}
      direction="Column"
      data-testid="members-drawer"
    >
      {!underRoomHeader && <MemberDrawerHeader joinedCount={joinedCount} onClose={onClose} />}
      <MemberList
        key={roomId}
        roomId={roomId}
        details={details}
        countLabel={underRoomHeader ? countLabelOf(joinedCount) : undefined}
      />
    </Box>
  );
}
