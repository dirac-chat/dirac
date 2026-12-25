import React, { ReactNode, useState } from 'react';
import classNames from 'classnames';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { FocusTrap } from 'focus-trap-react';
import { Avatar, Button, Icon, IconSrc, Icons, Menu, RectCords, Text } from 'folds';
import { useAccount } from '../../../../backend/hooks';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { JoinAddressPrompt } from '../../../components/join-address-prompt';
import { PopOut } from '../../../components/popout';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import { EXPLORE_ROOMS } from '../../../features/explore-rooms/ExploreEntry';
import { exploreStartPath } from '../../../features/explore-rooms/place';
import { useClientConfig } from '../../../hooks/useClientConfig';
import { navigateAfterModalHistory } from '../../../hooks/useModalHistoryClose';
import { useMenuInDrawer } from '../../../hooks/usePointerInput';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useSwitchAccount } from '../../../hooks/useSwitchAccount';
import { samePath } from '../../../state/accountSwitch';
import { useOpenCreateBox } from '../../../state/createBox';
import { useSetMobileNavOpen } from '../../../state/mobileNav';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import { stopPropagation } from '../../../utils/keyboard';
import { getAddAccountPath } from '../../auth/addAccountPath';
import {
  encodeSearchParamValueArray,
  getSpaceLobbyPath,
  getSpacePath,
  withSearchParam,
} from '../../pathUtils';
import type { _RoomSearchParams } from '../../paths';
import * as css from './CreateTab.css';

type EntryProps = {
  icon: IconSrc;
  name: string;
  /** Within the card of the account that is chosen. */
  inCard: boolean;
  onClick: () => void;
  'data-testid'?: string;
};

function Entry({ icon, name, inCard, ...props }: EntryProps) {
  const surface = ContainerColor({ variant: inCard ? 'SurfaceVariant' : 'Surface' });
  return (
    <button type="button" className={classNames(surface, css.Entry)} {...props}>
      <Icon size="400" src={icon} />
      <Text size="H6">{name}</Text>
    </button>
  );
}

/** An account to choose, on a rail with one "+" for all. */
type Choice = { account: string; name: string; picture: ReactNode };

type ChooseAccountProps = {
  choices: Choice[];
  chosen: string;
  onChoose: (account: string) => void;
};

function ChooseAccount({ choices, chosen, onChoose }: ChooseAccountProps) {
  return (
    <div className={css.Choices}>
      <Text size="L400">Add to {choices.find((one) => one.account === chosen)?.name}</Text>
      <div className={css.Pictures} role="radiogroup" aria-label="Account">
        {choices.map(({ account, name, picture }) => (
          <button
            key={account}
            type="button"
            role="radio"
            className={css.Choice}
            aria-checked={account === chosen}
            aria-label={name}
            onClick={() => onChoose(account)}
          >
            <Avatar className={css.ChoicePicture}>{picture}</Avatar>
          </button>
        ))}
      </div>
    </div>
  );
}

/** Opens the Add Account dialog over the page that is open. */
function AddAccount({ onOpen }: { onOpen: () => void }) {
  const dialog = getAddAccountPath(useLocation());
  const icon = <Icon src={Icons.UserPlus} size="200" />;
  return (
    <Button
      data-testid="add-account-tab"
      as={Link}
      to={dialog}
      radii="400"
      size="500"
      fill="Soft"
      variant="Secondary"
      before={icon}
      onClick={onOpen}
    >
      <Text size="B500" as="span">
        Add Account
      </Text>
    </Button>
  );
}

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
  const inDrawer = useMenuInDrawer(anchor);
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const [chosen, setChosen] = useState<string>();
  const adding = chosen ?? account ?? ownAccount;
  /** The account a space is to be opened for, while its address is asked for. */
  const [joining, setJoining] = useState<string>();

  const navigate = useNavigate();
  const location = useLocation();
  const switchTo = useSwitchAccount();
  const createBox = useOpenCreateBox();
  const clientConfig = useClientConfig();
  const setListOverPage = useSetMobileNavOpen();

  const openAt = (whose: string, path: string) => {
    // The page that is open already is not a step Back returns to.
    if (whose === openAccount) navigate(path, { replace: samePath(path, location.pathname) });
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
  const explore = () => {
    openAt(adding, exploreStartPath(clientConfig, adding));
    // The list of rooms can lie over that very page.
    if (adding === openAccount) setListOverPage(false);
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

  const inCard = !!choices;
  const entries = (
    <>
      <Entry icon={Icons.Space} name="Create Space" inCard={inCard} onClick={then(createSpace)} />
      <Entry
        icon={Icons.Link}
        name="Join with an address"
        inCard={inCard}
        onClick={then(() => setJoining(adding))}
      />
      <Entry
        icon={Icons.Explore}
        name={EXPLORE_ROOMS}
        inCard={inCard}
        data-testid="explore-tab"
        onClick={then(explore)}
      />
    </>
  );

  return (
    <>
      <SidebarItemTooltip tooltip="Add">
        {(triggerRef) => (
          <SidebarItem
            ref={triggerRef}
            as="button"
            type="button"
            className={css.Plus}
            aria-label="Add"
            aria-expanded={!!anchor}
            data-testid="create-tab"
            onClick={(evt) => {
              const cords = evt.currentTarget.getBoundingClientRect();
              setAnchor((current) => (current ? undefined : cords));
            }}
          >
            <SidebarAvatar className={css.PlusFace} outlined>
              <Icon src={Icons.Plus} />
            </SidebarAvatar>
          </SidebarItem>
        )}
      </SidebarItemTooltip>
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
              isKeyForward: ({ key }: KeyboardEvent) => ['ArrowDown', 'ArrowRight'].includes(key),
              isKeyBackward: ({ key }: KeyboardEvent) => ['ArrowUp', 'ArrowLeft'].includes(key),
              escapeDeactivates: stopPropagation,
            }}
          >
            <Menu style={inDrawer ? { width: '100%' } : undefined}>
              {choices ? (
                <div className={css.Sheet}>
                  <div className={css.Card} data-testid="add-to-account">
                    {choices.length > 1 && (
                      <ChooseAccount choices={choices} chosen={adding} onChoose={setChosen} />
                    )}
                    {entries}
                  </div>
                  <AddAccount onOpen={close} />
                </div>
              ) : (
                <div className={css.Entries}>{entries}</div>
              )}
            </Menu>
          </FocusTrap>
        }
      />
      {joining !== undefined && (
        <JoinAddressPrompt
          onCancel={() => setJoining(undefined)}
          onOpen={(roomIdOrAlias, viaServers) => {
            setJoining(undefined);
            // Where there is room for it a space opens at its lobby: another
            // page would lead there, and lose the servers on the way.
            const path = phone ? getSpacePath(roomIdOrAlias) : getSpaceLobbyPath(roomIdOrAlias);
            const through: _RoomSearchParams | undefined = viaServers && {
              viaServers: encodeSearchParamValueArray(viaServers),
            };
            openAt(joining, through ? withSearchParam(path, through) : path);
          }}
        />
      )}
    </>
  );
}
