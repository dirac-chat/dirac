import React, {
  ChangeEventHandler,
  KeyboardEventHandler,
  MouseEventHandler,
  useCallback,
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

import { stopPropagation } from '../../utils/keyboard';
import { PopOut } from '../../components/popout';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';

/** How long typing in the field waits before the address it shows is looked up. */
const TYPING_WAIT_MS = 700;

/** An address as the pages take it: no surrounding spaces, no slash at the end. */
const asPicked = (address: string): string => address.trim().replace(/\/+$/, '');

export function ServerPicker({
  server,
  serverList,
  allowCustomServer,
  onServerChange,
  onEditedChange,
}: {
  server: string;
  serverList: string[];
  allowCustomServer?: boolean;
  onServerChange: (server: string) => void;
  /**
   * Told whether the field shows another address than `server`, from the
   * first keystroke that makes it differ until the page is on the address
   * it shows (`ServerPendingProvider`).
   */
  onEditedChange?: (edited: boolean) => void;
}) {
  const [serverMenuAnchor, setServerMenuAnchor] = useState<RectCords>();
  const serverInputRef = useRef<HTMLInputElement>(null);

  const serverRef = useRef(server);
  serverRef.current = server;
  const onEditedRef = useRef(onEditedChange);
  onEditedRef.current = onEditedChange;
  const onServerChangeRef = useRef(onServerChange);
  onServerChangeRef.current = onServerChange;

  const reportEdited = useCallback(() => {
    const shown = serverInputRef.current?.value ?? serverRef.current;
    onEditedRef.current?.(asPicked(shown) !== asPicked(serverRef.current));
  }, []);

  useEffect(() => {
    // sync input with it outside server changes
    if (serverInputRef.current && serverInputRef.current.value !== server) {
      serverInputRef.current.value = server;
    }
    reportEdited();
  }, [server, reportEdited]);

  // The lookup typing has scheduled, if any. Picking a server by other means
  // drops it, so that it cannot move the page away afterward; so does leaving.
  const typingTimer = useRef<number>(undefined);
  const cancelTyping = useCallback(() => {
    if (typingTimer.current !== undefined) {
      window.clearTimeout(typingTimer.current);
      typingTimer.current = undefined;
    }
  }, []);
  useEffect(() => cancelTyping, [cancelTyping]);

  const pick = (picked: string) => {
    cancelTyping();
    if (serverInputRef.current) serverInputRef.current.value = picked;
    reportEdited();
    onServerChange(picked);
  };

  const handleServerChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    cancelTyping();
    reportEdited();
    const inputServer = asPicked(evt.target.value);
    if (!inputServer) return;
    typingTimer.current = window.setTimeout(() => {
      typingTimer.current = undefined;
      onServerChangeRef.current(inputServer);
    }, TYPING_WAIT_MS);
  };

  const handleKeyDown: KeyboardEventHandler<HTMLInputElement> = (evt) => {
    if (evt.key === 'ArrowDown') {
      evt.preventDefault();
      setServerMenuAnchor(undefined);
    }
    if (evt.key === 'Enter') {
      evt.preventDefault();
      const inputServer = asPicked(evt.currentTarget.value);
      if (inputServer) pick(inputServer);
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
    cancelTyping();
    navigateAfterModalHistory(() => {
      setServerMenuAnchor(undefined);
      pick(selectedServer);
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
