import React, { ReactNode, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { FocusTrap } from 'focus-trap-react';
import { Avatar, Box, Icon, IconSrc, Icons, Menu, MenuItem, RectCords, Text, config } from 'folds';
import { useAccount } from '../../../../backend/hooks';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { JoinAddressPrompt } from '../../../components/join-address-prompt';
import { PopOut } from '../../../components/popout';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import { exploreStartPath } from '../../../features/explore-rooms/place';
import { useClientConfig } from '../../../hooks/useClientConfig';
import { navigateAfterModalHistory } from '../../../hooks/useModalHistoryClose';
import { useMenuInDrawer } from '../../../hooks/usePointerInput';
import { useSwitchAccount } from '../../../hooks/useSwitchAccount';
import { useOpenCreateBox } from '../../../state/createBox';
import { stopPropagation } from '../../../utils/keyboard';
import { getAddAccountPath } from '../../auth/addAccountPath';
import {
  encodeSearchParamValueArray,
  getHomeRoomPath,
  getSpacePath,
  withSearchParam,
} from '../../pathUtils';
import type { _RoomSearchParams } from '../../paths';
import * as css from './CreateTab.css';

type EntryProps = {
  icon: IconSrc;
  name: string;
  mobile: boolean;
  onClick: () => void;
  className?: string;
  'data-testid'?: string;
};

function Entry({ icon, name, mobile, ...props }: EntryProps) {
  return (
    <MenuItem
      {...props}
      size={mobile ? '400' : '300'}
      radii="300"
      before={<Icon size="100" src={icon} />}
    >
      <Text as="span" size="T300" truncate>
        {name}
      </Text>
    </MenuItem>
  );
}

/** An account to choose, on a rail with one "+" for all. */
type Choice = { account: string; name: string; picture: ReactNode };

type CreateTabProps = {
  /** Whose spaces it adds to; without one, the open account's. */
  account?: string;
  /** One "+" for all of these. It starts with the open one, and offers Add Account too. */
  choices?: Choice[];
};

export function CreateTab({ account, choices }: CreateTabProps) {
  const ownAccount = useAccount();
  // With an account named, this is on another account's part of the rail.
  const openAccount = account === undefined ? ownAccount : undefined;
  const [anchor, setAnchor] = useState<RectCords>();
  const mobile = useMenuInDrawer(anchor);
  const [chosen, setChosen] = useState<string>();
  const adding = chosen ?? account ?? ownAccount;
  /** The account a room is to be opened for, while its address is asked for. */
  const [joining, setJoining] = useState<string>();

  const navigate = useNavigate();
  const location = useLocation();
  const switchTo = useSwitchAccount();
  const createBox = useOpenCreateBox();
  const clientConfig = useClientConfig();

  const openAt = (whose: string, path: string) => {
    if (whose === openAccount) navigate(path);
    else switchTo(whose, { kind: 'path', path }).catch(() => undefined);
  };
  const createSpace = () => {
    if (adding === openAccount) {
      createBox({ kind: 'space' });
      return;
    }
    switchTo(adding, { kind: 'home' })
      .then(({ status }) => {
        if (status === 'opened') createBox({ kind: 'space', account: adding });
      })
      .catch(() => undefined);
  };
  const close = () => {
    setAnchor(undefined);
    setChosen(undefined);
  };
  // A sheet has a step of its own in the history: it is taken back before
  // anything else opens, or Back would come to it again.
  const then = (act: () => void) => () =>
    navigateAfterModalHistory(() => {
      close();
      act();
    });

  const several = choices && choices.length > 1 ? choices : undefined;
  const entries = (
    <>
      <Entry icon={Icons.Space} name="Create Space" mobile={mobile} onClick={then(createSpace)} />
      <Entry
        icon={Icons.Link}
        name="Join with Address"
        mobile={mobile}
        onClick={then(() => setJoining(adding))}
      />
      <Entry
        icon={Icons.Explore}
        name="Explore Rooms"
        mobile={mobile}
        data-testid="explore-tab"
        onClick={then(() => openAt(adding, exploreStartPath(clientConfig, adding)))}
      />
    </>
  );

  return (
    <>
      <SidebarItem
        as="button"
        type="button"
        aria-label="Add"
        aria-expanded={!!anchor}
        data-testid="create-tab"
        onClick={(evt) => {
          const cords = evt.currentTarget.getBoundingClientRect();
          setAnchor((current) => (current ? undefined : cords));
        }}
      >
        <SidebarItemTooltip tooltip="Add">
          {(triggerRef) => (
            <SidebarAvatar ref={triggerRef} outlined>
              <Icon src={Icons.Plus} />
            </SidebarAvatar>
          )}
        </SidebarItemTooltip>
      </SidebarItem>
      <PopOut
        anchor={anchor}
        position="Right"
        align="Center"
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              returnFocusOnDeactivate: false,
              onDeactivate: close,
              clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
              allowOutsideClick: drawerAwareAllowOutsideClick,
              isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
              isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
              escapeDeactivates: stopPropagation,
            }}
          >
            <Menu style={mobile ? { width: '100%' } : undefined}>
              <Box
                direction="Column"
                gap="100"
                style={{ padding: mobile ? config.space.S200 : config.space.S100 }}
              >
                {choices ? (
                  <>
                    <div className={css.Card} data-testid="add-to-account">
                      {several && (
                        <>
                          <div className={css.Choices} role="radiogroup" aria-label="Account">
                            {several.map((choice) => (
                              <button
                                key={choice.account}
                                type="button"
                                role="radio"
                                className={css.Choice}
                                aria-checked={choice.account === adding}
                                aria-label={choice.name}
                                title={choice.account}
                                onClick={() => setChosen(choice.account)}
                              >
                                <Avatar size="400">{choice.picture}</Avatar>
                              </button>
                            ))}
                          </div>
                          <Text className={css.AddTo} size="L400" truncate>
                            {`Add to ${several.find((one) => one.account === adding)?.name ?? ''}`}
                          </Text>
                        </>
                      )}
                      {entries}
                    </div>
                    <Entry
                      icon={Icons.UserPlus}
                      name="Add Account"
                      mobile={mobile}
                      className={css.AddAccount}
                      data-testid="add-account-tab"
                      onClick={then(() => navigate(getAddAccountPath(location)))}
                    />
                  </>
                ) : (
                  entries
                )}
              </Box>
            </Menu>
          </FocusTrap>
        }
      />
      {joining !== undefined && (
        <JoinAddressPrompt
          onCancel={() => setJoining(undefined)}
          onOpen={(roomIdOrAlias, viaServers, eventId) => {
            setJoining(undefined);
            const path = eventId
              ? getHomeRoomPath(roomIdOrAlias, eventId)
              : getSpacePath(roomIdOrAlias);
            openAt(
              joining,
              viaServers
                ? withSearchParam<_RoomSearchParams>(path, {
                    viaServers: encodeSearchParamValueArray(viaServers),
                  })
                : path
            );
          }}
        />
      )}
    </>
  );
}
