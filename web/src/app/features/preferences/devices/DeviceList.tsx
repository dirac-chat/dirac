import React, { useState } from 'react';
import { Badge, Icon, IconButton, Icons, Text } from 'folds';
import type { Device } from '../../../../backend/protocol.gen';
import {
  useAccount,
  useCommand,
  useSessionVerification,
  useSignIn,
  useStreamValue,
} from '../../../../backend/hooks';
import { useKeptRead } from '../../../hooks/useKeptRead';
import { openExternalUrl, openExternalUrlOnceKnown } from '../../../utils/desktop';
import { timeDayMonYear, timeHourMinute, today, yesterday } from '../../../utils/time';
import { deviceVerification } from '../../recovery/recoveryNeed';
import { useCanScan } from '../../verification/qr';
import { Act, Flag, TextValue } from '../controls';
import { Row, Spot, StateIcon } from '../rows';
import { useSetting } from '../store';
import { Problem, reasonOf, useAct } from '../useAct';
import { LogOutDevices } from './LogOutDevices';

export const deviceName = (device: Device): string => device.displayName || device.deviceId;

/** When the homeserver last heard of a device. */
const useSeen = () => {
  const [dateFormat] = useSetting('dateFormat');
  const [hour24Clock] = useSetting('hour24Clock');
  const [zone] = useSetting('timeZone');
  return (ts: number): string => {
    const time = timeHourMinute(ts, hour24Clock, zone);
    if (today(ts, zone)) return `Last seen today at ${time}`;
    if (yesterday(ts, zone)) return `Last seen yesterday at ${time}`;
    return `Last seen ${timeDayMonYear(ts, dateFormat, zone)} at ${time}`;
  };
};

/** Where the homeserver's identity provider lists the account's devices, if it has one. */
const useDevicePages = (others: Device[]) => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const deviceIds = others.map((device) => device.deviceId).sort();
  return useKeptRead({
    view: [account, signIn ?? null, 'device-pages'],
    revision: deviceIds,
    enabled: deviceIds.length > 0,
    read: () => command('devices.accountManagement', { deviceIds }),
  });
};

/** What a device is to the account, as far as this one can judge. */
const trustOf = (device: Device, judging: boolean): { good?: boolean; words?: string } => {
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
  canVerify,
  picked,
  onPick,
  onLogOut,
}: {
  device: Device;
  /** Whether this device can say which others are verified. */
  judging: boolean;
  canVerify: boolean;
  /** Whether it is one of those to log out; undefined while none are chosen. */
  picked?: boolean;
  onPick: (picked: boolean) => void;
  onLogOut?: () => Promise<void> | void;
}) {
  const command = useCommand();
  const canScan = useCanScan();
  const seen = useSeen();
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
      before={
        <StateIcon
          good={trust.good}
          icon={trust.good === false ? Icons.Warning : Icons.ShieldUser}
        />
      }
      title={
        <>
          {name}{' '}
          {device.current && (
            <Badge as="span" variant="Secondary" fill="Soft" size="400" radii="300">
              <Text as="span" size="L400">
                This device
              </Text>
            </Badge>
          )}
        </>
      }
      note={[trust.words, device.lastSeenTs && seen(device.lastSeenTs)].filter(Boolean).join(' · ')}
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
  const session = useSessionVerification(account);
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
  // With an identity provider only its own pages end a session.
  const provided = !!provider?.devices || Object.keys(provider?.remove ?? {}).length > 0;
  const judging = deviceVerification(session) === true;

  const logOutAtProvider = async (deviceId: string) => {
    // In the click itself: a browser opens no window later.
    const page = openExternalUrlOnceKnown();
    try {
      const { remove } = await command('devices.accountManagement', { deviceIds: [deviceId] });
      const url = remove[deviceId] ?? provider?.devices;
      if (!url) throw new Error('Your homeserver did not say where this device is logged out.');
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
          note={devices.length > 0 ? 'What shows is what it knew last.' : undefined}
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
      {pages.error !== null && pages.error !== undefined && !provider && (
        <Row
          title="Your homeserver did not say how devices are logged out"
          note={reasonOf(pages.error)}
        >
          <Act icon={Icons.Reload} onClick={() => pages.refetch()}>
            Try again
          </Act>
        </Row>
      )}
      {provider?.devices && (
        <Row title="Your homeserver's page of your devices" note="There you can also log them out.">
          <Act
            icon={Icons.External}
            onClick={() => openExternalUrl(provider.devices ?? '').catch(() => undefined)}
          >
            Open
          </Act>
        </Row>
      )}
      {!provided && others.length > 1 && (
        <Row title={picked ? `${picked.length} chosen` : 'Log out several devices'}>
          {picked ? (
            <>
              <Act onClick={() => setPicked(undefined)}>Cancel</Act>
              {picked.length > 0 && (
                <Act tone="Critical" onClick={() => setLeaving(picked)}>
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
          ready={list?.status !== 'checking'}
          onDone={() => setPicked(undefined)}
          onClose={() => setLeaving(undefined)}
        />
      )}
    </>
  );
}
