import React, { FormEventHandler, useRef, useState, useId } from 'react';
import { useNavigate } from 'react-router-dom';
import { FocusTrap } from 'focus-trap-react';
import {
  Avatar,
  Box,
  Button,
  Dialog,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Overlay,
  OverlayBackdrop,
  Text,
  config,
  Scroll,
} from 'folds';
import { OverlayCenter } from '../../../components/OverlayCenter';
import {
  NavCategory,
  NavCategoryHeader,
  NavItem,
  NavItemContent,
  NavLink,
} from '../../../components/nav';
import { getExploreFeaturedPath, getExploreServerPath } from '../../pathUtils';
import { useClientConfig } from '../../../hooks/useClientConfig';
import {
  useExploreFeaturedSelected,
  useExploreServer,
} from '../../../hooks/router/useExploreSelected';
import { getMxIdServer } from '../../../utils/matrix';
import { useAccount } from '../../../../backend/hooks';
import { useNavToActivePathMapper } from '../../../hooks/useNavToActivePathMapper';
import { FindRoomBar } from '../../../components/find-room-bar/FindRoomBar';
import { PageNav, PageNavContent, PageNavHeader } from '../../../components/page';
import { stopPropagation } from '../../../utils/keyboard';
import { FullScreenView } from '../../../components/FullScreenView';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { navigateAfterModalHistory } from '../../../hooks/useModalHistoryClose';

export function AddServer() {
  const id = useId();
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const navigate = useNavigate();
  const [dialog, setDialog] = useState(false);
  const serverInputRef = useRef<HTMLInputElement>(null);

  const getInputServer = (): string | undefined => {
    const serverInput = serverInputRef.current;
    if (!serverInput) return undefined;
    const server = serverInput.value.trim();
    return server || undefined;
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    const server = getInputServer();
    if (!server) return;
    // explore(server);

    navigateAfterModalHistory(() => {
      navigate(getExploreServerPath(server));
      setDialog(false);
    });
  };

  const content = (
    <Box
      as="form"
      onSubmit={handleSubmit}
      style={{ padding: config.space.S400 }}
      direction="Column"
      gap="400"
    >
      <Text priority="400">Add server name to explore public communities.</Text>
      <Box direction="Column" gap="100">
        <Text id={`${id}server`} size="L400">
          Server Name
        </Text>
        <Input
          aria-labelledby={`${id}server`}
          ref={serverInputRef}
          name="serverInput"
          variant="Background"
          required
        />
      </Box>
      <Box direction="Column" gap="200">
        <Button type="submit" variant="Secondary" fill="Soft">
          <Text size="B400">View</Text>
        </Button>
      </Box>
    </Box>
  );

  return (
    <>
      {mobile ? (
        dialog && (
          <FullScreenView
            title="Add Server"
            scope="add-server"
            requestClose={() => setDialog(false)}
          >
            <Box grow="Yes">
              <Scroll size="300" hideTrack>
                {content}
              </Scroll>
            </Box>
          </FullScreenView>
        )
      ) : (
        <Overlay open={dialog} backdrop={<OverlayBackdrop />}>
          <OverlayCenter>
            <FocusTrap
              focusTrapOptions={{
                initialFocus: false,
                clickOutsideDeactivates: true,
                onDeactivate: () => setDialog(false),
                escapeDeactivates: stopPropagation,
              }}
            >
              <Dialog variant="Surface">
                <Header
                  style={{
                    padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
                    borderBottomWidth: config.borderWidth.B300,
                  }}
                  variant="Surface"
                  size="500"
                >
                  <Box grow="Yes">
                    <Text size="H4">Add Server</Text>
                  </Box>
                  <IconButton
                    size="300"
                    onClick={() => setDialog(false)}
                    radii="300"
                    aria-label="Close"
                  >
                    <Icon src={Icons.Cross} />
                  </IconButton>
                </Header>
                {content}
              </Dialog>
            </FocusTrap>
          </OverlayCenter>
        </Overlay>
      )}
      <Button
        variant="Secondary"
        fill="Soft"
        size="300"
        before={<Icon size="100" src={Icons.Plus} />}
        onClick={() => setDialog(true)}
      >
        <Text size="B300" truncate>
          Add Server
        </Text>
      </Button>
    </>
  );
}

export function Explore() {
  useNavToActivePathMapper('explore');
  const userId = useAccount();
  const clientConfig = useClientConfig();
  const userServer = userId ? getMxIdServer(userId) : undefined;
  const servers =
    clientConfig.featuredCommunities?.servers?.filter((server) => server !== userServer) ?? [];

  const featuredSelected = useExploreFeaturedSelected();
  const selectedServer = useExploreServer();

  return (
    <PageNav>
      <PageNavHeader outlined={false}>
        <Box grow="Yes" gap="300">
          <Box grow="Yes">
            <Text size="H4" truncate>
              Explore Community
            </Text>
          </Box>
        </Box>
      </PageNavHeader>
      <FindRoomBar />

      <PageNavContent>
        <Box direction="Column" gap="300">
          <NavCategory>
            <NavItem variant="Background" radii="400" aria-selected={featuredSelected}>
              <NavLink to={getExploreFeaturedPath()}>
                <NavItemContent>
                  <Box as="span" grow="Yes" alignItems="Center" gap="200">
                    <Avatar size="200" radii="400">
                      <Icon src={Icons.Bulb} size="100" filled={featuredSelected} />
                    </Avatar>
                    <Box as="span" grow="Yes">
                      <Text as="span" size="Inherit" truncate>
                        Featured
                      </Text>
                    </Box>
                  </Box>
                </NavItemContent>
              </NavLink>
            </NavItem>
            {userServer && (
              <NavItem
                variant="Background"
                radii="400"
                aria-selected={selectedServer === userServer}
              >
                <NavLink to={getExploreServerPath(userServer)}>
                  <NavItemContent>
                    <Box as="span" grow="Yes" alignItems="Center" gap="200">
                      <Avatar size="200" radii="400">
                        <Icon
                          src={Icons.Server}
                          size="100"
                          filled={selectedServer === userServer}
                        />
                      </Avatar>
                      <Box as="span" grow="Yes">
                        <Text as="span" size="Inherit" truncate>
                          {userServer}
                        </Text>
                      </Box>
                    </Box>
                  </NavItemContent>
                </NavLink>
              </NavItem>
            )}
          </NavCategory>
          {servers.length > 0 && (
            <NavCategory>
              <NavCategoryHeader>
                <Text size="O400" style={{ paddingLeft: config.space.S200 }}>
                  Servers
                </Text>
              </NavCategoryHeader>
              {servers.map((server) => (
                <NavItem
                  key={server}
                  variant="Background"
                  radii="400"
                  aria-selected={server === selectedServer}
                >
                  <NavLink to={getExploreServerPath(server)}>
                    <NavItemContent>
                      <Box as="span" grow="Yes" alignItems="Center" gap="200">
                        <Avatar size="200" radii="400">
                          <Icon src={Icons.Server} size="100" filled={server === selectedServer} />
                        </Avatar>
                        <Box as="span" grow="Yes">
                          <Text as="span" size="Inherit" truncate>
                            {server}
                          </Text>
                        </Box>
                      </Box>
                    </NavItemContent>
                  </NavLink>
                </NavItem>
              ))}
            </NavCategory>
          )}
          <Box direction="Column">
            <AddServer />
          </Box>
        </Box>
      </PageNavContent>
    </PageNav>
  );
}
