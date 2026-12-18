import React, {
  ChangeEventHandler,
  KeyboardEventHandler,
  MouseEventHandler,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  Box,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Menu,
  MenuItem,
  RectCords,
  Text,
  config,
} from 'folds';
import { FocusTrap } from 'focus-trap-react';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';

import { useDebounce } from '../../hooks/useDebounce';
import { stopPropagation } from '../../utils/keyboard';
import { PopOut } from '../../components/popout';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';

export function ServerPicker({
  server,
  serverList,
  allowCustomServer,
  onServerChange,
}: {
  server: string;
  serverList: string[];
  allowCustomServer?: boolean;
  onServerChange: (server: string) => void;
}) {
  const [serverMenuAnchor, setServerMenuAnchor] = useState<RectCords>();
  const serverInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // sync input with it outside server changes
    if (serverInputRef.current && serverInputRef.current.value !== server) {
      serverInputRef.current.value = server;
    }
  }, [server]);

  const debounceServerSelect = useDebounce(onServerChange, { wait: 700 });

  const handleServerChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    const inputServer = evt.target.value.trim();
    if (inputServer) debounceServerSelect(inputServer);
  };

  const handleKeyDown: KeyboardEventHandler<HTMLInputElement> = (evt) => {
    if (evt.key === 'ArrowDown') {
      evt.preventDefault();
      setServerMenuAnchor(undefined);
    }
    if (evt.key === 'Enter') {
      evt.preventDefault();
      const inputServer = evt.currentTarget.value.trim();
      if (inputServer) onServerChange(inputServer);
    }
  };

  const handleServerSelect: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const selectedServer = evt.currentTarget.getAttribute('data-server');
    if (!selectedServer) {
      setServerMenuAnchor(undefined);
      return;
    }
    // Where the menu has an entry of its own in the history, it goes
    // first: the homeserver's page pushed on top of it would leave it
    // behind, for Back to land on even after signing in.
    navigateAfterModalHistory(() => {
      setServerMenuAnchor(undefined);
      onServerChange(selectedServer);
    });
  };

  const handleOpenServerMenu: MouseEventHandler<HTMLElement> = (evt) => {
    const target = evt.currentTarget.parentElement ?? evt.currentTarget;
    setServerMenuAnchor(target.getBoundingClientRect());
  };

  return (
    <Box direction="Column" gap="100">
      <Text as="label" htmlFor="auth-server" size="L400">
        Homeserver
      </Text>
      <Input
        id="auth-server"
        autoCapitalize="none"
        spellCheck={false}
        ref={serverInputRef}
        style={{ paddingRight: config.space.S200 }}
        variant={allowCustomServer ? 'Background' : 'Surface'}
        outlined
        defaultValue={server}
        onChange={handleServerChange}
        onKeyDown={handleKeyDown}
        size="500"
        readOnly={!allowCustomServer}
        onClick={allowCustomServer ? undefined : handleOpenServerMenu}
        after={
          serverList.length === 0 || (serverList.length === 1 && !allowCustomServer) ? undefined : (
            <PopOut
              anchor={serverMenuAnchor}
              position="Bottom"
              align="End"
              offset={4}
              content={
                <FocusTrap
                  focusTrapOptions={{
                    initialFocus: false,
                    onDeactivate: () => setServerMenuAnchor(undefined),
                    clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                    allowOutsideClick: drawerAwareAllowOutsideClick,
                    isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                    isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                    escapeDeactivates: stopPropagation,
                  }}
                >
                  <Menu>
                    <Header size="300" style={{ padding: `0 ${config.space.S200}` }}>
                      <Text size="L400">Homeserver List</Text>
                    </Header>
                    <div style={{ padding: config.space.S100, paddingTop: 0 }}>
                      {serverList?.map((serverName) => (
                        <MenuItem
                          key={serverName}
                          radii="300"
                          aria-pressed={serverName === server}
                          data-server={serverName}
                          onClick={handleServerSelect}
                        >
                          <Text>{serverName}</Text>
                        </MenuItem>
                      ))}
                    </div>
                  </Menu>
                </FocusTrap>
              }
            >
              <IconButton
                aria-label="Choose homeserver"
                onClick={handleOpenServerMenu}
                variant={allowCustomServer ? 'Background' : 'Surface'}
                size="300"
                aria-pressed={!!serverMenuAnchor}
                radii="300"
              >
                <Icon src={Icons.ChevronBottom} />
              </IconButton>
            </PopOut>
          )
        }
      />
    </Box>
  );
}
