import React, {
  Fragment,
  ReactNode,
  RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Icon, Icons, Text } from 'folds';
import { useAtom, useSetAtom } from 'jotai';
import {
  draggable,
  dropTargetForElements,
  monitorForElements,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { autoScrollForElements } from '@atlaskit/pragmatic-drag-and-drop-auto-scroll/element';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/utils/combine';
import type { AccountSummary } from '../../../../backend/protocol.gen';
import {
  AccountProvider,
  useAccount,
  useCommand,
  useStreamItems,
  useStreamValue,
} from '../../../../backend/hooks';
import { accountOpening, loggedInAccounts } from '../../../state/backend';
import {
  SidebarAvatar,
  SidebarItem,
  SidebarItemTooltip,
  SidebarStack,
} from '../../../components/sidebar';
import { unreadDescription } from '../../../components/unread-badge';
import { UserAvatar } from '../../../components/user-avatar';
import { nameInitials } from '../../../utils/common';
import { getMxIdLocalPart } from '../../../utils/matrix';
import { getAddAccountPath } from '../../auth/addAccountPath';
import { useSelectedSpace } from '../../../hooks/router/useSelectedSpace';
import { makeMediaClient } from '../../../utils/media/mediaClient';
import { MediaClientProvider } from '../../../hooks/useMediaClient';
import { useSwitchAccount } from '../../../hooks/useSwitchAccount';
import {
  getSwitchFailure,
  reportSwitchFailure,
  subscribeSwitchFailure,
} from '../../../state/accountSwitch';
import { AccountDataEvent } from '../../../../types/matrix/accountData';
import {
  InCinnySpacesContent,
  sidebarContent,
  sidebarItemWithout,
} from '../../../hooks/useSidebarItems';
import { useOpenSpaceSettings } from '../../../state/hooks/spaceSettings';
import { spaceInviteAtom } from '../../../state/spaceInvite';
import { InviteUserPrompt } from '../../../components/invite-user-prompt';
import { HomeTab } from './HomeTab';
import { SpaceTabs } from './SpaceTabs';
import { CreateTab } from './CreateTab';
import { AccountShieldMark, UnverifiedTab } from './UnverifiedTab';
import { AccountOverview, accountOverview, keptSpacesOf } from './accountOverview';
import { RailGroupProvider, RailSlot } from './RailSlot';
import { useRailKnown } from '../../../hooks/useListsKnown';
import { useRailPins } from '../../../hooks/useRailPins';
import {
  OtherFolder,
  OtherSpaceTile,
  OtherTileMenu,
  SpaceMenuActions,
  UnreadMark,
  useTileMenu,
} from './OtherAccountTiles';
import {
  readOpenedSidebarFolders,
  writeOpenedSidebarFolders,
} from '../../../state/openedSidebarFolder';
import {
  TouchDropKind,
  liftedDragPreview,
  touchItem,
  touchTarget,
  useTouchDrag,
  useTouchReorder,
} from './touchReorder';
import { ReadFailuresContext } from '../../../features/room/NoticeToasts';
import { ORDER_NOT_SAVED, useAccountOrder } from './accountOrder';
import { ReorderAccounts } from './ReorderAccounts';
import { isPhoneTouchScreen } from '../../../hooks/useScreenSize';
import * as css from './AccountRail.css';

const COLLAPSED_KEY = 'dirac-rail-collapsed';

const readCollapsed = (): Set<string> => {
  try {
    const stored = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]');
    return new Set(Array.isArray(stored) ? stored.filter((x) => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
};

export const nameOf = (summary: AccountSummary): string =>
  summary.displayName ?? getMxIdLocalPart(summary.account) ?? summary.account;

/**
 * Whether an account's pictures can load through its own media client.
 * Without one they show as initials, never through another account's.
 */
const hasOwnMedia = (summary: AccountSummary): boolean => !!(summary.homeserver && summary.slot);

export function AccountPicture({
  summary,
  own = true,
}: {
  summary: AccountSummary;
  own?: boolean;
}) {
  const name = nameOf(summary);
  return (
    <UserAvatar
      userId={summary.account}
      src={own || hasOwnMedia(summary) ? summary.avatarUrl : undefined}
      alt={name}
      renderFallback={() => <Text size="H4">{nameInitials(name)}</Text>}
    />
  );
}

const isAccountDrag = (data: Record<string, unknown>) => data.type === 'account-group';

/** The scope of the account groups' touch reordering (`touchReorder`). */
const TOUCH_SCOPE = 'accounts';
const gapKey = (before?: string) => `gap:${before ?? ''}`;
const groupKey = (account: string) => `group:${account}`;
/** The account a group, or its picture, stands for. */
const groupOf = (key: string) => (key.startsWith('group:') ? key.slice(6) : key);

function AccountDropGap({ before }: { before?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  const touch = useTouchDrag(TOUCH_SCOPE, gapKey(before));
  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    return dropTargetForElements({
      element,
      canDrop: ({ source }) => isAccountDrag(source.data),
      getData: () => ({ before }),
      onDragEnter: () => setOver(true),
      onDragLeave: () => setOver(false),
      onDrop: () => setOver(false),
    });
  }, [before]);
  return (
    <div
      ref={ref}
      className={css.DropGap}
      data-testid="account-drop-gap"
      data-drop-above={over || touch.drop !== undefined}
      {...touchTarget(TOUCH_SCOPE, gapKey(before))}
      aria-hidden
    />
  );
}

type GroupProps = {
  summary: AccountSummary;
  active: boolean;
  collapsed: boolean;
  /** The user toggled the group in this session: it slides. */
  animate: boolean;
  onToggle: (account: string) => void;
  head: (ref: RefObject<HTMLButtonElement | null>) => ReactNode;
  /** The spaces pinned to stay while collapsed (`useRailPins`). */
  pins: ReadonlySet<string>;
  /**
   * The spaces on the rail that stay while collapsed: pinned, with a
   * mention, or open (`keptSpacesOf`).
   */
  kept: readonly string[];
  togglePin: (spaceId: string) => void;
  children: ReactNode;
};

/**
 * The spaces that have been kept since the group was mounted: a folder's
 * spaces among them have a stand-in tile, hidden while not kept, so they
 * slide out as they slid in rather than vanish.
 */
const useStandIns = (kept: readonly string[]): ReadonlySet<string> => {
  const ever = useRef<ReadonlySet<string>>(new Set());
  if (kept.some((spaceId) => !ever.current.has(spaceId))) {
    ever.current = new Set([...ever.current, ...kept]);
  }
  return ever.current;
};

/**
 * One account on the rail: its avatar (its Home), and below it, collapsible,
 * its spaces and its add button.
 */
function AccountGroup({
  summary,
  active,
  collapsed,
  animate,
  onToggle,
  head,
  pins,
  kept,
  togglePin,
  children,
}: GroupProps) {
  const name = nameOf(summary);
  // Collapsed, the group still holds its kept spaces: only the rest of it
  // slides shut, each item in its own slot (`RailSlot`).
  const closed = collapsed && kept.length === 0;
  const keptSet = useMemo(() => new Set(kept), [kept]);
  // Once on the screen, what changes by itself (a mention that comes or is
  // read) slides as the user's own toggle does; the first render does not.
  const [settled, setSettled] = useState(false);
  useEffect(() => setSettled(true), []);
  const sliding = animate || settled;
  const standIns = useStandIns(kept);
  const railGroup = useMemo(
    () => ({ collapsed, animate: sliding, pinned: pins, kept: keptSet, standIns, togglePin }),
    [collapsed, sliding, pins, keptSet, standIns, togglePin]
  );
  const handle = useRef<HTMLButtonElement>(null);
  const touch = useTouchDrag(TOUCH_SCOPE, summary.account);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    const element = handle.current;
    if (!element) return undefined;
    return draggable({
      element,
      getInitialData: () => ({ type: 'account-group', account: summary.account }),
      onGenerateDragPreview: liftedDragPreview,
      onDragStart: () => setDragging(true),
      onDrop: () => setDragging(false),
    });
  }, [summary.account]);
  return (
    <div
      data-testid="account-group"
      data-account={summary.account}
      data-active={active}
      {...touchTarget(TOUCH_SCOPE, groupKey(summary.account))}
    >
      <div
        className={css.Head}
        data-active-group={active}
        data-collapsed={closed}
        data-drag-source={dragging || touch.lifted}
        {...touchItem(TOUCH_SCOPE, summary.account)}
      >
        {head(handle)}
      </div>
      <div
        className={css.Collapsible}
        data-collapsed={closed}
        data-animate={sliding}
        inert={closed}
      >
        <div className={css.CollapsibleInner}>
          <div className={css.Body} data-active-group={active}>
            <div className={css.Divider} />
            <RailGroupProvider value={railGroup}>{children}</RailGroupProvider>
          </div>
        </div>
      </div>
      <div className={css.Foot} data-active-group={active && !closed}>
        <button
          type="button"
          className={css.Toggle}
          data-collapsed={collapsed}
          data-animate={animate}
          onClick={() => onToggle(summary.account)}
          aria-label={collapsed ? `Expand ${name}` : `Collapse ${name}`}
          aria-expanded={!collapsed}
          data-testid="account-toggle"
        >
          <Icon size="50" src={Icons.ChevronTop} />
        </button>
      </div>
    </div>
  );
}

/**
 * What the open account's picture counts, by the rules every group uses:
 * its direct chats, rooms in no space and invites; collapsed, everything.
 */
const useAccountCounts = (account: string) => {
  const rooms = useStreamItems('rooms', {}, account);
  const spaces = useStreamItems('spaces', {}, account);
  const content = useStreamValue('accountData', { type: AccountDataEvent.CinnySpaces }, account) as
    | InCinnySpacesContent
    | null
    | undefined;
  return useMemo(
    () => accountOverview(rooms, spaces, content ?? undefined),
    [rooms, spaces, content]
  );
};

/** Kept while equal, so the group's slots do not change for a new list. */
const useKeptSpaces = (
  overview: AccountOverview,
  pins: ReadonlySet<string>,
  open?: string
): readonly string[] => {
  const next = keptSpacesOf(overview.items, pins, overview.unreadOf, open);
  const last = useRef(next);
  if (last.current.join('\n') !== next.join('\n')) last.current = next;
  return last.current;
};

type ListedGroupProps = {
  /** Its own "+" below its spaces; a phone's rail has one for all at its end. */
  withAdd: boolean;
} & Omit<GroupProps, 'head' | 'children' | 'active' | 'pins' | 'kept' | 'togglePin'> & {
    /** Opens the Reorder Accounts sheet; absent with one account. */
    onReorderAccounts?: () => void;
  };

type OpenGroupProps = ListedGroupProps & {
  scrollRef: RefObject<HTMLDivElement | null>;
};

/**
 * The invite prompt a space menu on another account's part of the rail
 * asked for, once that account is the open one.
 */
function PendingSpaceInvite() {
  const [request, setRequest] = useAtom(spaceInviteAtom);
  if (!request) return null;
  return <InviteUserPrompt roomId={request.roomId} requestClose={() => setRequest(undefined)} />;
}

/** The open account: today's tiles, ordering, folders, drag and menus. */
function OpenAccountGroup({ scrollRef, onReorderAccounts, withAdd, ...props }: OpenGroupProps) {
  const { summary, collapsed } = props;
  const selectedSpace = useSelectedSpace();
  const counts = useAccountCounts(summary.account);
  const switchTo = useSwitchAccount();
  const { pins, togglePin } = useRailPins(summary.account);
  const kept = useKeptSpaces(counts, pins, selectedSpace);
  return (
    <AccountGroup
      {...props}
      pins={pins}
      kept={kept}
      togglePin={togglePin}
      active
      head={(ref) => (
        <>
          <HomeTab
            buttonRef={ref}
            avatar={<AccountPicture summary={summary} />}
            avatarClassName={css.AccountAvatar}
            label={nameOf(summary)}
            unread={collapsed ? counts.allBut(kept) : counts.home}
            current={!!selectedSpace}
            onReorderAccounts={onReorderAccounts}
            everything={{ rooms: counts.allRooms, unread: counts.anyRoomUnread }}
          />
          {accountOpening(summary) === 'sessionEnded' ? (
            <AccountShieldMark
              summary={summary}
              onClick={() => switchTo(summary.account, { kind: 'home' })}
            />
          ) : (
            <UnverifiedTab />
          )}
        </>
      )}
    >
      <SpaceTabs scrollRef={scrollRef} embedded />
      {withAdd && (
        <RailSlot flush>
          <SidebarStack className={css.AddStack}>
            <CreateTab />
          </SidebarStack>
        </RailSlot>
      )}
      <PendingSpaceInvite />
    </AccountGroup>
  );
}

/**
 * An account that is not the open one, read from its own streams: its
 * Home, its spaces in its own order, and its add button, each opening the
 * account where it was left.
 */
function OtherAccountGroup({ onReorderAccounts, withAdd, ...props }: ListedGroupProps) {
  const { summary, collapsed } = props;
  const { account } = summary;
  const switchTo = useSwitchAccount();
  const rooms = useStreamItems('rooms', {}, account);
  const spaces = useStreamItems('spaces', {}, account);
  const streamed = useStreamValue(
    'accountData',
    { type: AccountDataEvent.CinnySpaces },
    account
  ) as InCinnySpacesContent | null | undefined;
  // The order written here (Unpin), shown at once and built on by the next
  // change while the account's own copy catches up with every write.
  const [written, setWritten] = useState<InCinnySpacesContent>();
  const writes = useRef(0);
  const writeChain = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    if (writes.current === 0) setWritten(undefined);
  }, [streamed]);
  const content = written ?? streamed ?? undefined;
  // Nothing of it shows before it is known where it stands.
  const known = useRailKnown(account);
  const overview = useMemo(
    () => accountOverview(known ? rooms : [], spaces, content ?? undefined),
    [known, rooms, spaces, content]
  );
  const byId = useMemo(() => new Map(rooms.map((room) => [room.roomId, room])), [rooms]);
  const { pins, togglePin } = useRailPins(account);
  const kept = useKeptSpaces(overview, pins);
  const standIns = useStandIns(kept);
  const name = nameOf(summary);
  const homeUnread = collapsed ? overview.allBut(kept) : overview.home;
  const picture = hasOwnMedia(summary);
  const open = useCallback(
    (destination: Parameters<typeof switchTo>[1]) => {
      switchTo(account, destination).catch(() => undefined);
    },
    [switchTo, account]
  );
  const [openedFolders, setOpenedFolders] = useState(() => readOpenedSidebarFolders(account));
  const toggleFolder = useCallback(
    (folderId: string) => {
      setOpenedFolders((current) => {
        const next = new Set(current);
        if (next.has(folderId)) next.delete(folderId);
        else next.add(folderId);
        writeOpenedSidebarFolders(account, next);
        return next;
      });
    },
    [account]
  );
  // What the menu of a space does as this account: Unpin writes its order
  // here; Invite and Space Settings need it on the screen, so they open the
  // space there first (the one-click switch) and then do what they say.
  const command = useCommand();
  const openSpaceSettings = useOpenSpaceSettings();
  const requestInvite = useSetAtom(spaceInviteAtom);
  const openThen = useCallback(
    (spaceId: string, then: () => void) => {
      switchTo(account, { kind: 'space', spaceId })
        .then((outcome) => {
          if (outcome.status === 'opened') then();
        })
        .catch(() => undefined);
    },
    [switchTo, account]
  );
  const actionsOf = (spaceId: string): SpaceMenuActions => ({
    unpin: overview.isOrphan(spaceId)
      ? undefined
      : () => {
          const next = sidebarContent(content, sidebarItemWithout(overview.items, spaceId));
          setWritten(next);
          writes.current += 1;
          // One save at a time for this account, in the order of the clicks:
          // two saves on their way at once can reach the homeserver in the
          // other order, and the earlier order would bring a space back.
          writeChain.current = writeChain.current.then(() =>
            command('account.setData', { type: AccountDataEvent.CinnySpaces, content: next })
              .catch(() => setWritten(undefined))
              .finally(() => {
                writes.current -= 1;
              })
          );
        },
    pinned: pins.has(spaceId),
    togglePin: () => togglePin(spaceId),
    invite: () => openThen(spaceId, () => requestInvite({ roomId: spaceId })),
    settings: () => openThen(spaceId, () => openSpaceSettings(spaceId)),
  });
  const homeMenu = useTileMenu((close, mobile) => (
    <OtherTileMenu
      rooms={overview.homeRooms}
      unread={!!overview.home}
      everything={{ rooms: overview.allRooms, unread: overview.anyRoomUnread }}
      close={close}
      mobile={mobile}
      onReorderAccounts={onReorderAccounts}
    />
  ));
  const spaceTile = (spaceId: string, key = spaceId) => {
    const space = byId.get(spaceId);
    if (!space) return null;
    return (
      <OtherSpaceTile
        key={key}
        space={space}
        picture={picture}
        unread={overview.unreadOf(spaceId)}
        rooms={overview.roomsIn(spaceId)}
        onOpen={() => open({ kind: 'space', spaceId })}
        actions={actionsOf(spaceId)}
      />
    );
  };

  return (
    <AccountGroup
      {...props}
      pins={pins}
      kept={kept}
      togglePin={togglePin}
      active={false}
      head={(ref) => (
        <>
          <SidebarItem
            ref={ref}
            as="button"
            type="button"
            onClick={() => open({ kind: 'home' })}
            onContextMenu={homeMenu.onContextMenu}
            data-touch-menu
            data-testid="account-home"
            aria-label={`${name}: Home`}
            aria-description={unreadDescription(homeUnread)}
          >
            <SidebarItemTooltip tooltip={name}>
              {(triggerRef) => (
                <SidebarAvatar ref={triggerRef} className={css.AccountAvatar}>
                  <AccountPicture summary={summary} own={false} />
                </SidebarAvatar>
              )}
            </SidebarItemTooltip>
            <UnreadMark unread={homeUnread} />
          </SidebarItem>
          {/* Beside the avatar, not in it: a click in the menu must not open
              the account. */}
          {homeMenu.menu}
          <AccountShieldMark summary={summary} onClick={() => open({ kind: 'home' })} />
        </>
      )}
    >
      {overview.items.length > 0 && (
        <SidebarStack className={css.SpacesStack}>
          {overview.items.map((item) => {
            if (typeof item === 'string') {
              return (
                <RailSlot key={item} pin={item}>
                  {spaceTile(item)}
                </RailSlot>
              );
            }
            const folderSpaces = item.content
              .map((spaceId) => byId.get(spaceId))
              .filter((space): space is NonNullable<typeof space> => !!space);
            return (
              <Fragment key={item.id}>
                <RailSlot>
                  <OtherFolder
                    folder={item}
                    spaces={folderSpaces}
                    picture={picture}
                    unread={overview.unreadOfAll(item.content)}
                    opened={openedFolders.has(item.id)}
                    onToggle={toggleFolder}
                  >
                    {item.content.map((spaceId) => spaceTile(spaceId))}
                  </OtherFolder>
                </RailSlot>
                {item.content
                  .filter((spaceId) => standIns.has(spaceId))
                  .map((spaceId) => (
                    <RailSlot key={spaceId} pin={spaceId} standIn>
                      {spaceTile(spaceId, `pinned:${spaceId}`)}
                    </RailSlot>
                  ))}
              </Fragment>
            );
          })}
        </SidebarStack>
      )}
      {withAdd && (
        <RailSlot flush>
          <SidebarStack className={css.AddStack}>
            <CreateTab account={account} />
          </SidebarStack>
        </RailSlot>
      )}
    </AccountGroup>
  );
}

/**
 * Binds what is below to an account that is not the open one: its commands
 * and streams go to its own sign-in, its pictures through its own media
 * client.
 */
export function OtherAccount({
  summary,
  children,
}: {
  summary: AccountSummary;
  children: ReactNode;
}) {
  const { account, signIn, homeserver, slot } = summary;
  const mediaClient = useMemo(
    () => (homeserver && slot ? makeMediaClient(homeserver, account, slot, signIn) : undefined),
    [homeserver, account, slot, signIn]
  );
  const bound = (
    <AccountProvider account={account} signIn={signIn}>
      {children}
    </AccountProvider>
  );
  return mediaClient ? (
    <MediaClientProvider value={mediaClient}>{bound}</MediaClientProvider>
  ) : (
    bound
  );
}

/** Says why the last switch to an account did not happen, for a moment. */
function SwitchFailure() {
  const failure = useSyncExternalStore(subscribeSwitchFailure, getSwitchFailure);
  useEffect(() => {
    if (!failure) return undefined;
    const timer = window.setTimeout(() => reportSwitchFailure(undefined), 6000);
    return () => window.clearTimeout(timer);
  }, [failure]);
  if (!failure) return null;
  return (
    <div className={css.Failure} role="status" data-testid="switch-failure">
      <Text size="T300">{failure.message}</Text>
    </div>
  );
}

/** Opens the Add Account dialog over the page that is open. */
function AddAccountTab() {
  const location = useLocation();
  return (
    <SidebarItem
      as={Link}
      to={getAddAccountPath(location)}
      data-testid="add-account-tab"
      aria-label="Add Account"
    >
      <SidebarItemTooltip tooltip="Add Account">
        {(triggerRef) => (
          <SidebarAvatar ref={triggerRef} outlined>
            <Icon src={Icons.UserPlus} />
          </SidebarAvatar>
        )}
      </SidebarItemTooltip>
    </SidebarItem>
  );
}

/**
 * The scrolling part of the rail: one group per signed-in account, in the
 * saved device order, then Add Account. One plain column: nothing sticks
 * and nothing scrolls by itself.
 */
export function AccountRail({ scrollRef }: { scrollRef: RefObject<HTMLDivElement | null> }) {
  const streamed = useStreamItems('accounts', {}, undefined);
  const saved = useMemo(() => loggedInAccounts(streamed), [streamed]);
  const { accounts, moveAccount, failed } = useAccountOrder(saved);
  const accountsRef = useRef(accounts);
  useEffect(() => {
    accountsRef.current = accounts;
  }, [accounts]);
  const [reordering, setReordering] = useState(false);
  const openReorder = useCallback(() => setReordering(true), []);
  // A move on the rail that was refused went back. The sheet says so itself,
  // and what it said is not said again as it closes.
  const reportFailure = useContext(ReadFailuresContext);
  const saidInSheet = useRef(false);
  useEffect(() => {
    if (!failed) saidInSheet.current = false;
    else if (reordering) saidInSheet.current = true;
    const told = failed && !saidInSheet.current;
    reportFailure('account order', told ? { message: ORDER_NOT_SAVED } : undefined);
  }, [failed, reordering, reportFailure]);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return undefined;
    return combine(
      autoScrollForElements({ element, canScroll: ({ source }) => isAccountDrag(source.data) }),
      monitorForElements({
        canMonitor: ({ source }) => isAccountDrag(source.data),
        onDrop: ({ source, location }) => {
          const target = location.current.dropTargets[0];
          if (!target || !element.contains(target.element)) return;
          moveAccount(source.data.account, target.data.before);
        },
      })
    );
  }, [moveAccount, scrollRef]);
  // The same moves by touch and pen (onto the gaps between the groups), and
  // by keyboard.
  useTouchReorder({
    scope: TOUCH_SCOPE,
    scrollRef,
    kinds: (target, source) => {
      const listed = accountsRef.current.map((entry) => entry.account);
      const at = listed.indexOf(source);
      // The gaps just above and below the group itself move nothing.
      const moves = (before: string) =>
        before !== source && (before === '' ? at !== listed.length - 1 : listed[at + 1] !== before);
      if (target.startsWith('gap:')) return moves(target.slice(4)) ? ['reorder-above'] : [];
      // A whole group, its picture or the spaces in it, stands for the gaps
      // above and below it: a gap is too thin for a finger to find.
      const group = groupOf(target);
      const index = listed.indexOf(group);
      if (index < 0) return [];
      const found: TouchDropKind[] = [];
      if (moves(group)) found.push('reorder-above');
      if (moves(listed[index + 1] ?? '')) found.push('reorder-below');
      return found;
    },
    place: (target, kind) => {
      if (target.startsWith('gap:')) return { target, kind };
      const listed = accountsRef.current.map((entry) => entry.account);
      const group = groupOf(target);
      const before = kind === 'reorder-below' ? listed[listed.indexOf(group) + 1] ?? '' : group;
      return { target: gapKey(before), kind: 'reorder-above' };
    },
    onDrop: (source, target) => {
      const before = target.slice(4);
      moveAccount(source, before === '' ? undefined : before);
    },
    onKeyboardMove: (source, direction) => {
      const listed = accountsRef.current.map((entry) => entry.account);
      const at = listed.indexOf(source);
      if (at < 0) return;
      if (direction === 'up') {
        if (at > 0) moveAccount(source, listed[at - 1]);
        return;
      }
      if (at < listed.length - 1) moveAccount(source, listed[at + 2]);
    },
  });
  const open = useAccount();
  // On a phone one "+" at the end serves every account; tablets and
  // computers keep one under each account, and Add Account.
  const sharedAdd = isPhoneTouchScreen();
  const picture = (summary: AccountSummary) =>
    summary.account === open ? (
      <AccountPicture summary={summary} />
    ) : (
      <OtherAccount summary={summary}>
        <AccountPicture summary={summary} own={false} />
      </OtherAccount>
    );
  const [collapsed, setCollapsed] = useState(readCollapsed);
  // Groups the user toggled in this session slide; the first render and the
  // saved state do not.
  const [animated, setAnimated] = useState<ReadonlySet<string>>(() => new Set());
  const onToggle = useCallback((account: string) => {
    setAnimated((current) => new Set(current).add(account));
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(account)) next.delete(account);
      else next.add(account);
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      } catch {
        // Kept for this page only.
      }
      return next;
    });
  }, []);

  return (
    <>
      {accounts.map((summary) => {
        const group = {
          summary,
          collapsed: collapsed.has(summary.account),
          animate: animated.has(summary.account),
          onToggle,
          onReorderAccounts: accounts.length > 1 ? openReorder : undefined,
          withAdd: !sharedAdd,
        };
        return (
          <Fragment key={summary.account}>
            <AccountDropGap before={summary.account} />
            {summary.account === open ? (
              <OpenAccountGroup scrollRef={scrollRef} {...group} />
            ) : (
              <OtherAccount summary={summary}>
                <OtherAccountGroup {...group} />
              </OtherAccount>
            )}
          </Fragment>
        );
      })}
      <AccountDropGap />
      <div className={css.Separator} />
      <SidebarStack className={css.AddStack}>
        {sharedAdd ? (
          <CreateTab
            choices={accounts.map((summary) => ({
              account: summary.account,
              name: nameOf(summary),
              picture: picture(summary),
            }))}
          />
        ) : (
          <AddAccountTab />
        )}
      </SidebarStack>
      <SwitchFailure />
      {reordering && (
        <ReorderAccounts
          accounts={accounts}
          onMove={moveAccount}
          failed={failed}
          picture={picture}
          requestClose={() => setReordering(false)}
        />
      )}
    </>
  );
}
