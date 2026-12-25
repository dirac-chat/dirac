import React, { useState } from 'react';
import { Badge, Icon, IconButton, Icons, Text } from 'folds';
import type { AccountManagement, Device } from '../../../../backend/protocol.gen';
import {
  useAccount,
  useCommand,
  useSessionVerification,
  useShownSessionVerification,
  useSignIn,
  useStreamStatus,
  useStreamValue,
} from '../../../../backend/hooks';
import { useKeptRead } from '../../../hooks/useKeptRead';
import { openExternalUrl, openExternalUrlOnceKnown } from '../../../utils/desktop';
import { deviceVerification } from '../../recovery/recoveryNeed';
import { useCanScan } from '../../verification/qr';
import { Act, Flag, TextValue } from '../controls';
import { Row, Spot, StateIcon } from '../rows';
import { Problem, reasonOf, useAct } from '../useAct';
import { useDates } from '../useDates';
import { LogOutDevices } from './LogOutDevices';

export const deviceName = (device: Device): string => device.displayName || device.deviceId;

const askedForPages = (answer: AccountManagement): AccountManagement => {
  if (answer.unreachable) throw new Error('Dirac could not reach your homeserver.');
  return answer;
};

/**
 * Where the homeserver's identity provider lists the account's devices, if it
 * has one. Until it has answered for these devices, none can be logged out:
 * neither here nor there is known to be the place.
 */
const useDevicePages = (others: Device[]) => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const deviceIds = others.map((device) => device.deviceId).sort();
  return useKeptRead({
    view: [account, signIn ?? null, 'device-pages'],
    revision: deviceIds,
    enabled: deviceIds.length > 0,
    read: async () => askedForPages(await command('devices.accountManagement', { deviceIds })),
  });
};

/** What a device is to the account, as far as this one can judge. */
const trustOf = (device: Device, judging: boolean): { good?: boolean; words?: string } => {
  if (device.verificationError) return { words: 'Dirac could not check its keys' };
  if (device.keysChanged) {
    return { good: false, words: 'Its keys changed since Dirac last saw it' };
  }
  if (device.hasKeys === false) return { words: 'No encryption' };
  if (!judging) return {};
  const verified = deviceVerification(device);
  if (verified === undefined) return {};
  return { good: verified, words: verified ? 'Verified' : 'Not verified' };
};

function DeviceRow({
  device,
  judging,
  checking,
  canVerify,
  picked,
  onPick,
  mayLogOut,
  onLogOut,
}: {
  device: Device;
  /** Whether this device can say which others are verified. */
  judging: boolean;
  /** Whether that is being read again: it stays, and nothing acts on it meanwhile. */
  checking: boolean;
  canVerify: boolean;
  /** Whether it is one of those to log out; undefined while none are chosen. */
  picked?: boolean;
  onPick: (picked: boolean) => void;
  mayLogOut: boolean;
  onLogOut?: () => Promise<void> | void;
}) {
  const command = useCommand();
  const canScan = useCanScan();
  const { moment } = useDates();
  const [open, setOpen] = useState(false);
  const renaming = useAct();
  const asking = useAct();
  const leaving = useAct();
  const name = deviceName(device);
  const trust = trustOf(device, judging);
  const rename = async (displayName: string) => {
    const { deviceId } = device;
    const renamed = await renaming.run(async () => {
      if (!displayName) throw new Error('A device needs a name.');
      await command('devices.rename', { deviceId, displayName });
    });
    if (renamed) setOpen(false);
  };
  const problem = asking.problem ?? leaving.problem;
  return (
    <Row
      name={device.deviceId}
      before={
        <StateIcon
          good={trust.good}
          icon={trust.good === false ? Icons.Warning : Icons.ShieldUser}
        />
      }
      title={
        <>
          <bdi>{name}</bdi>{' '}
          {device.current && (
            <Badge as="span" variant="Secondary" fill="Soft" size="400" radii="300">
              <Text as="span" size="L400">
                This device
              </Text>
            </Badge>
          )}
        </>
      }
      note={[
        trust.words && checking ? `${trust.words}, checking again` : trust.words,
        device.lastSeenTs && `Last seen ${moment(device.lastSeenTs)}`,
      ]
        .filter(Boolean)
        .join(' · ')}
      under={
        (open || problem) && (
          <>
            <Problem>{problem}</Problem>
            {open && (
              <TextValue
                label={`Name of ${name}`}
                value={device.displayName ?? ''}
                placeholder={device.deviceId}
                note={
                  <>
                    Others can see the name. Device ID: {device.deviceId}
                    {device.lastSeenIp && `, last address: ${device.lastSeenIp}`}
                  </>
                }
                problem={renaming.problem}
                busy={renaming.busy}
                onSave={rename}
              />
            )}
          </>
        )
      }
    >
      {canVerify && picked === undefined && (
        <Act
          tone="Primary"
          busy={asking.busy}
          disabled={checking}
          label={`Verify ${name}`}
          onClick={() =>
            asking.run(() =>
              command('crypto.requestDeviceVerification', { deviceId: device.deviceId, canScan })
            )
          }
        >
          Verify
        </Act>
      )}
      {picked !== undefined && !device.current ? (
        <Flag on={picked} icon={Icons.Check} label={`Log out ${name}`} onChange={onPick}>
          Log out
        </Flag>
      ) : (
        <>
          <IconButton
            size="300"
            radii="400"
            variant="Surface"
            fill="None"
            aria-label={`Name and details of ${name}`}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <Icon src={Icons.Pencil} size="100" filled={open} />
          </IconButton>
          {onLogOut && (
            <IconButton
              size="300"
              radii="400"
              variant="Surface"
              fill="None"
              aria-label={`Log out ${name}`}
              aria-busy={leaving.busy || undefined}
              disabled={!mayLogOut}
              onClick={() => leaving.run(async () => onLogOut())}
            >
              <Icon src={Icons.Power} size="100" />
            </IconButton>
          )}
        </>
      )}
    </Row>
  );
}

/** Every device the account is signed in on. */
export function DeviceList() {
  const command = useCommand();
  const account = useAccount();
  const list = useStreamValue('devices', {}, account);
  const listStatus = useStreamStatus('devices', {}, account);
  const shown = useShownSessionVerification(account);
  const proven = useSessionVerification(account);
  const [picked, setPicked] = useState<string[]>();
  const [leaving, setLeaving] = useState<string[]>();
  const refreshing = useAct();
  const devices = list?.devices ?? [];
  const here = devices.find((device) => device.current);
  const others = devices
    .filter((device) => !device.current)
    .sort((a, b) => (b.lastSeenTs ?? 0) - (a.lastSeenTs ?? 0));
  const pages = useDevicePages(others);
  const { data: provider } = pages;
  const listRead = listStatus === 'ready' && list?.status === 'ready';
  const mayLogOut = listRead && pages.current && !pages.refreshing;
  // With an identity provider only its own pages end a session.
  const provided = !!provider?.devices || Object.keys(provider?.remove ?? {}).length > 0;
  const judging = deviceVerification(shown) === true;
  const checking = !listRead || (judging && deviceVerification(proven) !== true);

  const logOutAtProvider = async (deviceId: string) => {
    // In the click itself: a browser opens no window later.
    const page = openExternalUrlOnceKnown();
    try {
      const now = askedForPages(
        await command('devices.accountManagement', { deviceIds: [deviceId] })
      );
      if (provider?.remove[deviceId] && !now.remove[deviceId]) {
        throw new Error('This device is not logged in any more.');
      }
      const url = now.remove[deviceId] ?? now.devices;
      if (!url) throw new Error('Your homeserver didn’t provide a link to sign out this device.');
      await page.open(url);
    } catch (error) {
      page.cancel();
      throw error;
    }
  };
  const logOut = (deviceId: string) =>
    provided ? logOutAtProvider(deviceId) : setLeaving([deviceId]);

  return (
    <>
      {list?.status === 'error' && (
        <Row
          before={<StateIcon good={false} />}
          title="Dirac could not read the list of your devices"
          under={refreshing.problem && <Problem>{refreshing.problem}</Problem>}
        >
          <Act
            icon={Icons.Reload}
            busy={refreshing.busy}
            onClick={() => refreshing.run(() => command('devices.refresh', {}))}
          >
            Try again
          </Act>
        </Row>
      )}
      <Spot s="deviceList">
        {[...(here ? [here] : []), ...others].map((device) => (
          <DeviceRow
            key={device.deviceId}
            device={device}
            judging={judging || device.current}
            checking={checking}
            mayLogOut={mayLogOut}
            canVerify={
              judging &&
              !device.current &&
              device.hasKeys !== false &&
              (deviceVerification(device) === false || !!device.keysChanged)
            }
            picked={picked?.includes(device.deviceId)}
            onPick={(on) =>
              setPicked((now = []) =>
                on ? [...now, device.deviceId] : now.filter((one) => one !== device.deviceId)
              )
            }
            onLogOut={device.current ? undefined : () => logOut(device.deviceId)}
          />
        ))}
      </Spot>
      {!!pages.error && (
        <Row
          title="Couldn’t find out how to sign devices out on this homeserver."
          note={reasonOf(pages.error)}
        >
          <Act icon={Icons.Reload} busy={pages.refreshing} onClick={() => pages.refetch()}>
            Try again
          </Act>
        </Row>
      )}
      {provider?.devices && (
        <Row title="Manage devices on your homeserver">
          <Act
            icon={Icons.External}
            onClick={() => openExternalUrl(provider.devices ?? '').catch(() => undefined)}
          >
            Open
          </Act>
        </Row>
      )}
      {provider && !provided && others.length > 1 && (
        <Row title={picked ? `${picked.length} chosen` : 'Log out several devices'}>
          {picked ? (
            <>
              <Act onClick={() => setPicked(undefined)}>Cancel</Act>
              {picked.length > 0 && (
                <Act tone="Critical" disabled={!mayLogOut} onClick={() => setLeaving(picked)}>
                  {`Log out ${picked.length}`}
                </Act>
              )}
            </>
          ) : (
            <Act label="Choose devices to log out" onClick={() => setPicked([])}>
              Choose…
            </Act>
          )}
        </Row>
      )}
      {leaving && (
        <LogOutDevices
          devices={others.filter((device) => leaving.includes(device.deviceId))}
          ready={mayLogOut}
          onDone={() => setPicked(undefined)}
          onClose={() => setLeaving(undefined)}
        />
      )}
    </>
  );
}
