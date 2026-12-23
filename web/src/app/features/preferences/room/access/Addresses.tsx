import React, { useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Box,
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
import { StateEvent } from '../../../../../types/matrix/room';
import { BackendError } from '../../../../../backend/client';
import { PopOut } from '../../../../components/popout';
import { useLocalAliases } from '../../../../hooks/useRoomAliases';
import { stopPropagation } from '../../../../utils/keyboard';
import { getMxIdServer } from '../../../../utils/matrix';
import { Act } from '../../controls';
import { Question } from '../../Question';
import { Row, Section, StateIcon } from '../../rows';
import { Doing, Problem, useAct } from '../../useAct';
import { useChangeState, useRoomHere, useStateContent } from '../room';
import {
  Address,
  addressesOf,
  typedAddress,
  withAlso,
  withMain,
  withoutAddress,
} from './addressList';
import * as css from '../room.css';

const TYPE = StateEvent.RoomCanonicalAlias;

/** What else can be done with an address than making it the main one. */
function More({
  address: { alias, shown, local },
  doing,
  onShow,
  onHide,
  onDelete,
}: {
  address: Address;
  doing: Doing;
  onShow: () => void;
  onHide: () => void;
  onDelete: () => void;
}) {
  const [cords, setCords] = useState<RectCords>();
  const close = () => setCords(undefined);
  const item = (words: string, act: () => void, critical = false) => (
    <MenuItem
      size="300"
      radii="300"
      variant={critical ? 'Critical' : 'Surface'}
      fill="None"
      role="menuitem"
      onClick={() => {
        close();
        act();
      }}
    >
      <Text size="T300">{words}</Text>
    </MenuItem>
  );
  return (
    <>
      <IconButton
        size="300"
        radii="400"
        variant="Surface"
        fill="None"
        aria-label={`More for ${alias}`}
        aria-haspopup="menu"
        aria-expanded={!!cords}
        aria-busy={doing.busy || undefined}
        disabled={doing.busy}
        onClick={(evt) => setCords(evt.currentTarget.getBoundingClientRect())}
      >
        <Icon src={Icons.VerticalDots} size="100" />
      </IconButton>
      <PopOut
        anchor={cords}
        offset={5}
        position="Bottom"
        align="End"
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: close,
              clickOutsideDeactivates: true,
              escapeDeactivates: stopPropagation,
              isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
              isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
            }}
          >
            <Menu role="menu" aria-label={alias}>
              <Box direction="Column" style={{ padding: config.space.S100 }}>
                {shown ? item('Stop showing it', onHide) : item('Show it to everyone', onShow)}
                {local && item('Delete…', onDelete, true)}
              </Box>
            </Menu>
          </FocusTrap>
        }
      />
    </>
  );
}

const NOTES = { main: 'Main address', also: 'Shown to everyone' };

function AddressRow({
  address,
  may,
  onRemove,
}: {
  address: Address;
  may: boolean;
  onRemove: (alias: string) => Promise<unknown>;
}) {
  const { alias, shown } = address;
  const change = useChangeState();
  const doing = useAct();
  const deleting = useAct();
  const [asking, setAsking] = useState(false);
  const hide = () => change(TYPE, (now) => withoutAddress(now, alias));
  return (
    <Row
      title={alias}
      note={shown ? NOTES[shown] : 'On your homeserver'}
      under={doing.problem && <Problem>{doing.problem}</Problem>}
    >
      {may && shown !== 'main' && (
        <Act
          label={`Make ${alias} the main address`}
          busy={doing.busy}
          onClick={() => doing.run(() => change(TYPE, (now) => withMain(now, alias)))}
        >
          Make main
        </Act>
      )}
      {may && (
        <More
          address={address}
          doing={doing}
          onShow={() => doing.run(() => change(TYPE, (now) => withAlso(now, alias)))}
          onHide={() => doing.run(hide)}
          onDelete={() => {
            deleting.clear();
            setAsking(true);
          }}
        />
      )}
      {asking && (
        <Question
          title="Delete this address?"
          act="Delete address"
          doing={deleting}
          onAct={() =>
            deleting.run(async () => {
              // Nobody is sent to an address that is gone: it goes from the room first.
              if (shown) await hide();
              await onRemove(alias);
              setAsking(false);
            })
          }
          onClose={() => setAsking(false)}
        >
          Links with {alias} stop working, and anyone on your homeserver can take the name.
        </Question>
      )}
    </Row>
  );
}

function AddAddress({ onAdd }: { onAdd: (alias: string) => Promise<unknown> }) {
  const { who } = useRoomHere();
  const server = getMxIdServer(who.account) ?? '';
  const adding = useAct();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [wrong, setWrong] = useState<string>();
  const problem = wrong ?? adding.problem;
  const close = () => {
    setOpen(false);
    setTyped('');
    setWrong(undefined);
    adding.clear();
  };
  const add = async () => {
    const next = typedAddress(typed, server);
    if ('problem' in next) {
      setWrong(next.problem);
      return;
    }
    const done = await adding.run(async () => {
      try {
        await onAdd(next.alias);
      } catch (error) {
        if (!(error instanceof BackendError) || error.matrix?.status !== 409) throw error;
        throw new Error(`${next.alias} is in use already.`);
      }
    });
    if (done) close();
  };
  return (
    <Row
      title="Add an address"
      under={
        // One given up while it was asked for can still have failed.
        !open ? (
          problem && <Problem>{problem}</Problem>
        ) : (
          <form
            className={css.Address}
            onSubmit={(evt) => {
              evt.preventDefault();
              add();
            }}
          >
            <Text size="T300" priority="300" aria-hidden>
              #
            </Text>
            <Input
              autoFocus
              variant="Secondary"
              size="300"
              radii="400"
              aria-label={`New address, before :${server}`}
              aria-invalid={!!problem || undefined}
              autoCapitalize="off"
              autoComplete="off"
              spellCheck={false}
              value={typed}
              readOnly={adding.busy}
              onChange={(evt: React.ChangeEvent<HTMLInputElement>) => {
                setTyped(evt.target.value);
                setWrong(undefined);
                adding.clear();
              }}
              onKeyDown={(evt) => {
                if (evt.key !== 'Escape' || typed || evt.nativeEvent.isComposing) return;
                evt.stopPropagation();
                close();
              }}
            />
            <Text size="T300" priority="300" aria-hidden>
              :{server}
            </Text>
            <Act onClick={close}>Cancel</Act>
            <Act submit tone="Primary" busy={adding.busy}>
              Add
            </Act>
            <Problem>{problem}</Problem>
          </form>
        )
      }
    >
      {!open && (
        <Act
          icon={Icons.Plus}
          label="Add an address"
          onClick={() => {
            adding.clear();
            setOpen(true);
          }}
        >
          Add
        </Act>
      )}
    </Row>
  );
}

/** Every address of the room: those it shows, and those only the homeserver knows. */
export function Addresses() {
  const { room, can } = useRoomHere();
  const content = useStateContent(TYPE);
  const { localAliases, addLocalAlias, removeLocalAlias } = useLocalAliases(room.roomId);
  const may = can.stateEvent(TYPE);
  const addresses = content ? addressesOf(content, localAliases.data ?? []) : [];
  const known = !!content && !!localAliases.data;
  return (
    <Section title="Addresses">
      {addresses.map((address) => (
        <AddressRow key={address.alias} address={address} may={may} onRemove={removeLocalAlias} />
      ))}
      {known && addresses.length === 0 && <Row title="None" />}
      {!!localAliases.error && (
        <Row
          before={<StateIcon good={false} />}
          title="Dirac could not read the addresses on your homeserver"
        >
          <Act icon={Icons.Reload} onClick={() => localAliases.refetch()}>
            Try again
          </Act>
        </Row>
      )}
      {may && <AddAddress onAdd={addLocalAlias} />}
    </Section>
  );
}
