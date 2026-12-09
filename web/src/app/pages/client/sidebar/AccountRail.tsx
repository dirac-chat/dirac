import React, {
  Fragment,
  ReactNode,
  RefObject,
  useCallback,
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
  useBackend,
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
import { accountOverview } from './accountOverview';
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

const nameOf = (summary: AccountSummary): string =>
  summary.displayName ?? getMxIdLocalPart(summary.account) ?? summary.account;

/**
 * Whether an account's pictures can load through its own media client.
 * Without one they show as initials, never through another account's.
 */
const hasOwnMedia = (summary: AccountSummary): boolean => !!(summary.homeserver && summary.slot);

function AccountPicture({ summary, own = true }: { summary: AccountSummary; own?: boolean }) {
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

function AccountDropGap({ before }: { before?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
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
      data-drop-above={over}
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
  children: ReactNode;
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
  children,
}: GroupProps) {
  const name = nameOf(summary);
  const handle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const element = handle.current;
    if (!element) return undefined;
    return draggable({
      element,
      getInitialData: () => ({ type: 'account-group', account: summary.account }),
    });
  }, [summary.account]);
  return (
    <div data-testid="account-group" data-account={summary.account} data-active={active}>
      <div className={css.Head} data-active-group={active} data-collapsed={collapsed}>
        {head(handle)}
      </div>
      <div
        className={css.Collapsible}
        data-collapsed={collapsed}
        data-animate={animate}
        inert={collapsed}
      >
        <div className={css.CollapsibleInner}>
          <div className={css.Body} data-active-group={active}>
            <div className={css.Divider} />
            {children}
          </div>
        </div>
      </div>
      <div className={css.Foot} data-active-group={active && !collapsed}>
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
  return useMemo(() => accountOverview(rooms, spaces, undefined), [rooms, spaces]);
};

type OpenGroupProps = Omit<GroupProps, 'head' | 'children' | 'active'> & {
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
function OpenAccountGroup({ scrollRef, ...props }: OpenGroupProps) {
  const { summary, collapsed } = props;
  const selectedSpace = useSelectedSpace();
  const counts = useAccountCounts(summary.account);
  const switchTo = useSwitchAccount();
  return (
    <AccountGroup
      {...props}
      active
      head={(ref) => (
        <>
          <HomeTab
            buttonRef={ref}
            avatar={<AccountPicture summary={summary} />}
            avatarClassName={css.AccountAvatar}
            label={nameOf(summary)}
            unread={collapsed ? counts.all : counts.home}
            current={!!selectedSpace}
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
      <SidebarStack className={css.AddStack}>
        <CreateTab />
      </SidebarStack>
      <PendingSpaceInvite />
    </AccountGroup>
  );
}

/**
 * An account that is not the open one, read from its own streams: its
 * Home, its spaces in its own order, and its add button, each opening the
 * account where it was left.
 */
function OtherAccountGroup(props: Omit<GroupProps, 'head' | 'children' | 'active'>) {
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
  const overview = useMemo(
    () => accountOverview(rooms, spaces, content ?? undefined),
    [rooms, spaces, content]
  );
  const byId = useMemo(() => new Map(rooms.map((room) => [room.roomId, room])), [rooms]);
  const name = nameOf(summary);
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
    invite: () => openThen(spaceId, () => requestInvite({ roomId: spaceId })),
    settings: () => openThen(spaceId, () => openSpaceSettings(spaceId)),
  });
  const homeMenu = useTileMenu((close, mobile) => (
    <OtherTileMenu
      rooms={overview.homeRooms}
      unread={!!overview.home}
      close={close}
      mobile={mobile}
    />
  ));
  const spaceTile = (spaceId: string) => {
    const space = byId.get(spaceId);
    if (!space) return null;
    return (
      <OtherSpaceTile
        key={spaceId}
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
      active={false}
      head={(ref) => (
        <>
          <SidebarItem
            ref={ref}
            as="button"
            type="button"
            onClick={() => open({ kind: 'home' })}
            onContextMenu={homeMenu.onContextMenu}
            data-testid="account-home"
            aria-label={`${name}: Home`}
          >
            <SidebarItemTooltip tooltip={name}>
              {(triggerRef) => (
                <SidebarAvatar ref={triggerRef} className={css.AccountAvatar}>
                  <AccountPicture summary={summary} own={false} />
                </SidebarAvatar>
              )}
            </SidebarItemTooltip>
            <UnreadMark unread={collapsed ? overview.all : overview.home} />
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
            if (typeof item === 'string') return spaceTile(item);
            const folderSpaces = item.content
              .map((spaceId) => byId.get(spaceId))
              .filter((space): space is NonNullable<typeof space> => !!space);
            return (
              <OtherFolder
                key={item.id}
                folder={item}
                spaces={folderSpaces}
                picture={picture}
                unread={overview.unreadOfAll(item.content)}
                opened={openedFolders.has(item.id)}
                onToggle={toggleFolder}
              >
                {item.content.map(spaceTile)}
              </OtherFolder>
            );
          })}
        </SidebarStack>
      )}
      <SidebarStack className={css.AddStack}>
        <CreateTab account={account} />
      </SidebarStack>
    </AccountGroup>
  );
}

/**
 * Binds what is below to an account that is not the open one: its commands
 * and streams go to its own sign-in, its pictures through its own media
 * client.
 */
function OtherAccount({ summary, children }: { summary: AccountSummary; children: ReactNode }) {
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
  const backend = useBackend();
  const [pending, setPending] = useState<string[]>();
  const saving = useRef(false);
  const accounts = useMemo(() => {
    if (!pending) return saved;
    const rank = new Map(pending.map((account, index) => [account, index]));
    return [...saved].sort(
      (a, b) => (rank.get(a.account) ?? pending.length) - (rank.get(b.account) ?? pending.length)
    );
  }, [pending, saved]);
  const accountsRef = useRef(accounts);
  useEffect(() => {
    accountsRef.current = accounts;
  }, [accounts]);
  const order = JSON.stringify(saved.map(({ account }) => account));
  useEffect(() => {
    if (pending && order === JSON.stringify(accounts.map(({ account }) => account))) {
      setPending(undefined);
    }
  }, [accounts, order, pending]);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return undefined;
    return combine(
      autoScrollForElements({ element, canScroll: ({ source }) => isAccountDrag(source.data) }),
      monitorForElements({
        canMonitor: ({ source }) => isAccountDrag(source.data),
        onDrop: ({ source, location }) => {
          const target = location.current.dropTargets[0];
          if (!target || !element.contains(target.element) || saving.current) return;
          const { account } = source.data;
          const { before } = target.data;
          const current = accountsRef.current.map((entry) => entry.account);
          if (typeof account !== 'string' || !current.includes(account) || account === before) {
            return;
          }
          const next = current.filter((entry) => entry !== account);
          const index = typeof before === 'string' ? next.indexOf(before) : next.length;
          if (index < 0) return;
          next.splice(index, 0, account);
          if (next.every((entry, i) => entry === current[i])) return;
          saving.current = true;
          setPending(next);
          backend
            .request('accounts.reorder', { accounts: next })
            .then(() => {
              // Give the accounts stream time to acknowledge the save. Another
              // window may already have superseded it.
              window.setTimeout(
                () => setPending((value) => (value === next ? undefined : value)),
                2000
              );
            })
            .catch(() => setPending(undefined))
            .finally(() => {
              saving.current = false;
            });
        },
      })
    );
  }, [backend, scrollRef]);
  const open = useAccount();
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
        <AddAccountTab />
      </SidebarStack>
      <SwitchFailure />
    </>
  );
}
