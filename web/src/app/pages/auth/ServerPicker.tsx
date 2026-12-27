import React, { KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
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
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { PopOut } from '../../components/popout';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';
import { belongsToComposing, stopPropagation } from '../../utils/keyboard';
import { AS_TYPED, Field, fieldId } from './formParts';
import { serverFromInput } from './serverAddress';
import * as css from './styles.css';

/** How long the typing rests before a name is taken for a homeserver's. */
const TYPING_RESTS_MS = 700;

type ServerListProps = {
  servers: string[];
  picked: string;
  onPick: (server: string) => void;
  onClose: () => void;
};

function ServerList({ servers, picked, onPick, onClose }: ServerListProps) {
  return (
    <FocusTrap
      focusTrapOptions={{
        // The button keeps it until a key goes into the list.
        initialFocus: false,
        onDeactivate: onClose,
        clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
        allowOutsideClick: drawerAwareAllowOutsideClick,
        escapeDeactivates: stopPropagation,
        isKeyForward: ({ key }: { key: string }) => key === 'ArrowDown',
        isKeyBackward: ({ key }: { key: string }) => key === 'ArrowUp',
      }}
    >
      <Menu variant="Surface">
        <Header size="300" style={{ padding: `0 ${config.space.S200}` }}>
          <Text size="L400">Homeserver List</Text>
        </Header>
        <div style={{ padding: config.space.S100, paddingTop: 0 }}>
          {servers.map((name) => (
            <MenuItem
              key={name}
              type="button"
              variant="Surface"
              radii="300"
              aria-pressed={name === picked}
              data-server={name}
              onClick={() => onPick(name)}
            >
              <Text as="span" truncate>
                {name}
              </Text>
            </MenuItem>
          ))}
        </div>
      </Menu>
    </FocusTrap>
  );
}

type ServerPickerProps = {
  /** The homeserver that is picked. */
  server: string;
  /** Those that the app offers. */
  serverList: string[];
  /** Whether another than those may be typed. */
  allowCustomServer?: boolean;
  /** Also called with `server` itself, which is to be looked up again then. */
  onServerChange: (server: string) => void;
  /** Whether the field shows another homeserver than `server`. */
  onEditedChange?: (edited: boolean) => void;
};

/** The field for the homeserver, with a list of those the app offers. */
export function ServerPicker({
  server,
  serverList,
  allowCustomServer = false,
  onServerChange,
  onEditedChange,
}: ServerPickerProps) {
  const [typed, setTyped] = useState(server);
  const [anchor, setAnchor] = useState<RectCords>();
  const field = useRef<HTMLInputElement>(null);

  const change = useRef(onServerChange);
  change.current = onServerChange;
  const wait = useRef<number | undefined>(undefined);
  const stopWaiting = () => window.clearTimeout(wait.current);
  useEffect(() => stopWaiting, []);

  /** What the field was left at as its homeserver was asked for. */
  const taken = useRef<string | undefined>(undefined);
  const take = (name: string) => {
    stopWaiting();
    taken.current = name;
    change.current(name);
  };

  // The homeserver changed: the field shows it, unless the user typed on
  // since the name they had typed was taken.
  const latestTyped = useRef(typed);
  latestTyped.current = typed;
  useLayoutEffect(() => {
    const own = taken.current === server;
    taken.current = undefined;
    if (own && serverFromInput(latestTyped.current) !== server) return;
    window.clearTimeout(wait.current);
    setTyped(server);
  }, [server]);

  const edited = serverFromInput(typed) !== serverFromInput(server);
  const tellEdited = useRef(onEditedChange);
  tellEdited.current = onEditedChange;
  // Before anything else can be pressed: it would go to the other homeserver.
  useLayoutEffect(() => tellEdited.current?.(edited), [edited, typed, server]);

  const onType = (text: string) => {
    setTyped(text);
    stopWaiting();
    const name = serverFromInput(text);
    if (name) wait.current = window.setTimeout(() => take(name), TYPING_RESTS_MS);
  };
  const onKeyDown = (evt: KeyboardEvent<HTMLInputElement>) => {
    if (evt.key !== 'Enter' || belongsToComposing(evt.nativeEvent)) return;
    evt.preventDefault();
    const name = serverFromInput(typed);
    if (!name) return;
    setTyped(name);
    take(name);
  };

  const openList = () => setAnchor(field.current?.parentElement?.getBoundingClientRect());
  const closeList = () => setAnchor(undefined);
  const pick = (name: string) =>
    // On a phone the list is a sheet with an entry in the history, which goes
    // before the new address comes.
    navigateAfterModalHistory(() => {
      closeList();
      setTyped(name);
      take(name);
    });
  const offersList = serverList.length > (allowCustomServer ? 0 : 1);

  return (
    <Field name="server" label="Homeserver">
      <PopOut
        anchor={anchor}
        position="Bottom"
        align="End"
        offset={4}
        content={
          <ServerList servers={serverList} picked={server} onPick={pick} onClose={closeList} />
        }
      >
        <Input
          {...AS_TYPED}
          ref={field}
          className={css.FieldBox}
          id={fieldId('server')}
          variant="Background"
          size="500"
          outlined
          style={{ paddingRight: config.space.S200 }}
          value={typed}
          readOnly={!allowCustomServer}
          onChange={(evt: React.ChangeEvent<HTMLInputElement>) => onType(evt.target.value)}
          onKeyDown={onKeyDown}
          onClick={!allowCustomServer && offersList ? openList : undefined}
          after={
            offersList && (
              <IconButton
                type="button"
                variant="Background"
                size="300"
                radii="300"
                aria-label="Choose homeserver"
                aria-pressed={!!anchor}
                onClick={openList}
              >
                <Icon src={Icons.ChevronBottom} />
              </IconButton>
            )
          }
        />
      </PopOut>
    </Field>
  );
}
