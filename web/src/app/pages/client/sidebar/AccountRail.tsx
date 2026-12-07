import React, { ReactNode, RefObject, useCallback, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAtomValue } from 'jotai';
import { Icon, Icons, Text } from 'folds';
import type { AccountSummary } from '../../../../backend/protocol.gen';
import {
  AccountProvider,
  useAccount,
  useStreamItems,
  useStreamValue,
} from '../../../../backend/hooks';
import { loggedInAccounts } from '../../../state/backend';
import {
  SidebarAvatar,
  SidebarItem,
  SidebarItemBadge,
  SidebarItemTooltip,
  SidebarStack,
} from '../../../components/sidebar';
import { UnreadBadge } from '../../../components/unread-badge';
import { UserAvatar } from '../../../components/user-avatar';
import { RoomAvatar } from '../../../components/room-avatar';
import { nameInitials } from '../../../utils/common';
import { getMxIdLocalPart } from '../../../utils/matrix';
import { getLoginPath } from '../../pathUtils';
import { useSelectedSpace } from '../../../hooks/router/useSelectedSpace';
import { makeMediaClient } from '../../../utils/media/mediaClient';
import { MediaClientProvider } from '../../../hooks/useMediaClient';
import { useSwitchAccount } from '../../../hooks/useSwitchAccount';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { allInvitesAtom } from '../../../state/room-list/inviteList';
import { aggregateNotificationUnread } from '../../../hooks/useRoomsNotificationPreferences';
import { AccountDataEvent } from '../../../../types/matrix/accountData';
import type { Unread } from '../../../../types/matrix/room';
import type { InCinnySpacesContent } from '../../../hooks/useSidebarItems';
import { HomeTab } from './HomeTab';
import { DirectTab } from './DirectTab';
import { InboxTab } from './InboxTab';
import { SpaceTabs } from './SpaceTabs';
import { CreateTab } from './CreateTab';
import { AccountShieldMark, UnverifiedTab } from './UnverifiedTab';
import { accountOverview, spacesOf } from './accountOverview';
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

function UnreadMark({ unread }: { unread: Unread | undefined }) {
  if (!unread) return null;
  return (
    <SidebarItemBadge hasCount={unread.total > 0}>
      <UnreadBadge highlight={unread.highlight > 0} count={unread.total} />
    </SidebarItemBadge>
  );
}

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

type GroupProps = {
  summary: AccountSummary;
  active: boolean;
  collapsed: boolean;
  /** The user toggled the group in this session: it slides. */
  animate: boolean;
  onToggle: (account: string) => void;
  head: ReactNode;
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
  return (
    <div data-testid="account-group" data-account={summary.account} data-active={active}>
      <div className={css.Head} data-active-group={active} data-collapsed={collapsed}>
        {head}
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

/** Everything unread of the open account: what its collapsed group shows. */
const useOpenAccountUnread = (): Unread | undefined => {
  const roomToUnread = useAtomValue(roomToUnreadAtom);
  const rooms = useAtomValue(allRoomsAtom);
  const invites = useAtomValue(allInvitesAtom);
  return useMemo(() => {
    const unread = aggregateNotificationUnread(rooms, roomToUnread);
    if (invites.length === 0) return unread;
    return {
      total: (unread?.total ?? 0) + invites.length,
      highlight: (unread?.highlight ?? 0) + invites.length,
      from: unread?.from ?? null,
    };
  }, [rooms, roomToUnread, invites]);
};

type OpenGroupProps = Omit<GroupProps, 'head' | 'children' | 'active'> & {
  scrollRef: RefObject<HTMLDivElement | null>;
};

/** The open account: today's tiles, ordering, folders, drag and menus. */
function OpenAccountGroup({ scrollRef, ...props }: OpenGroupProps) {
  const { summary, collapsed } = props;
  const selectedSpace = useSelectedSpace();
  const everything = useOpenAccountUnread();
  return (
    <AccountGroup
      {...props}
      active
      head={
        <>
          <HomeTab
            avatar={<AccountPicture summary={summary} />}
            avatarClassName={css.AccountAvatar}
            label={nameOf(summary)}
            unread={collapsed ? everything : undefined}
            current={!!selectedSpace}
          />
          <UnverifiedTab variant="shield" />
        </>
      }
    >
      <SidebarStack className={css.SpacesStack}>
        <DirectTab />
        <InboxTab />
      </SidebarStack>
      <SpaceTabs scrollRef={scrollRef} embedded />
      <SidebarStack className={css.AddStack}>
        <CreateTab />
      </SidebarStack>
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
  const content = useStreamValue('accountData', { type: AccountDataEvent.CinnySpaces }, account) as
    | InCinnySpacesContent
    | null
    | undefined;
  const overview = useMemo(
    () => accountOverview(rooms, spaces, content ?? undefined),
    [rooms, spaces, content]
  );
  const byId = useMemo(() => new Map(rooms.map((room) => [room.roomId, room])), [rooms]);
  const name = nameOf(summary);
  const open = useCallback(
    (destination: Parameters<typeof switchTo>[1]) => {
      switchTo(account, destination).catch(() => undefined);
    },
    [switchTo, account]
  );

  return (
    <AccountGroup
      {...props}
      active={false}
      head={
        <>
          <SidebarItem
            as="button"
            type="button"
            onClick={() => open({ kind: 'home' })}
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
          <AccountShieldMark account={account} />
        </>
      }
    >
      {overview.items.length > 0 && (
        <SidebarStack className={css.SpacesStack}>
          {spacesOf(overview.items).map((spaceId) => {
            const space = byId.get(spaceId);
            if (!space) return null;
            return (
              <SidebarItem
                key={spaceId}
                as="button"
                type="button"
                data-id={spaceId}
                aria-label={space.name}
                onClick={() => open({ kind: 'space', spaceId })}
              >
                <SidebarItemTooltip tooltip={space.name}>
                  {(triggerRef) => (
                    <SidebarAvatar ref={triggerRef}>
                      <RoomAvatar
                        roomId={spaceId}
                        src={hasOwnMedia(summary) ? space.avatarUrl : undefined}
                        alt={space.name}
                        renderFallback={() => <Text size="H4">{nameInitials(space.name, 2)}</Text>}
                      />
                    </SidebarAvatar>
                  )}
                </SidebarItemTooltip>
                <UnreadMark unread={overview.unreadOf(spaceId)} />
              </SidebarItem>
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

function AddAccountTab() {
  const navigate = useNavigate();
  return (
    <SidebarItem
      as="button"
      type="button"
      data-testid="add-account"
      aria-label="Add Account"
      onClick={() => navigate(getLoginPath())}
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
 * order they were added, then Add Account. One plain column: nothing sticks
 * and nothing scrolls by itself.
 */
export function AccountRail({ scrollRef }: { scrollRef: RefObject<HTMLDivElement | null> }) {
  const accounts = loggedInAccounts(useStreamItems('accounts', {}, undefined));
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
        if (summary.account === open) {
          return <OpenAccountGroup key={summary.account} scrollRef={scrollRef} {...group} />;
        }
        return (
          <OtherAccount key={summary.account} summary={summary}>
            <OtherAccountGroup {...group} />
          </OtherAccount>
        );
      })}
      <div className={css.Separator} />
      <SidebarStack className={css.AddStack}>
        <AddAccountTab />
      </SidebarStack>
    </>
  );
}
