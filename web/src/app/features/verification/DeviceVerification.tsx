import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Box, Button, Icons, Spinner, Text, color, config, toRem } from 'folds';
import { deviceVerification, verificationCheckDescription } from '../recovery/recoveryNeed';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import {
  AccountProvider,
  useAccount,
  useCommand,
  useStreamStatus,
  useStreamValue,
  useSessionVerification,
  useShownSessionVerification,
} from '../../../backend/hooks';
import { AccountSummary, EndedElsewhere, Verification } from '../../../backend/protocol.gen';
import { RecoveryDialog, RecoveryDialogProps } from '../recovery/RecoveryDialogs';
import { Actions } from '../../components/PhonePage';
import { BackupProgress } from '../recovery/BackupProgress';
import { IDENTITY_REPLACED_NOTICE, messageKeysDescription } from '../recovery/messageKeys';
import { MessageKeysProvider, useMessageKeys } from '../recovery/MessageKeysProvider';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { deviceOnlyAdvice, isLive, notVouchedSummary, otherDeviceLabel } from './verification';
import { openVerificationAtom } from '../../state/verificationRequest';
import { QrCodeView, QrScanner, useCanScan } from './qr';
import { BackendError } from '../../../backend/client';
import { showableAccount } from '../../state/backend';

// What another device of the account did with a request shown here.
const ENDED_ELSEWHERE: Record<EndedElsewhere, string> = {
  answered: 'Answered on another device.',
  canceled: 'Canceled on another device.',
  verified: 'Verified on another device.',
};

type Action = 'accept' | 'confirm' | 'cancel' | 'mismatch' | 'again' | 'emoji';

function Emojis({ verification }: { verification: Verification }) {
  const { emojis, decimals } = verification;
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  if (emojis) {
    return (
      <Box
        className={ContainerColor({ variant: 'SurfaceVariant' })}
        style={{ padding: config.space.S300, borderRadius: config.radii.R400 }}
        justifyContent="Center"
        wrap="Wrap"
        gap="300"
        data-testid="verification-emojis"
      >
        {emojis.map((emoji, index) => (
          <Box
            // The same emoji can come up twice; the position tells them apart.
            // eslint-disable-next-line react/no-array-index-key
            key={index}
            style={{ width: toRem(phone ? 72 : 64) }}
            direction="Column"
            alignItems="Center"
            gap="100"
          >
            <Text
              as="span"
              style={{ fontSize: toRem(phone ? 40 : 32), lineHeight: toRem(phone ? 52 : 40) }}
            >
              {emoji.symbol}
            </Text>
            <Text as="span" size="T200" align="Center">
              {emoji.description}
            </Text>
          </Box>
        ))}
      </Box>
    );
  }
  return (
    <Box
      className={ContainerColor({ variant: 'SurfaceVariant' })}
      style={{ padding: config.space.S300, borderRadius: config.radii.R400 }}
      justifyContent="Center"
      gap="400"
      data-testid="verification-emojis"
    >
      {(decimals ?? []).map((number, index) => (
        // eslint-disable-next-line react/no-array-index-key
        <Text key={index} size="H4" style={{ fontFamily: 'monospace' }}>
          {number}
        </Text>
      ))}
    </Box>
  );
}

/**
 * The verification of this device with another device of the account, or of
 * the account with another user, from the request to the end. It shows up
 * wherever the user is, on both sides: on the one that asked, and on the one
 * that is asked.
 */
/**
 * What a verification in which this device verified another one of the
 * account says at its end: that device is verified only while its row in
 * the account's devices says so, for the keys the verification compared. A
 * device gone since, or one that took its ID with other keys, is not the
 * one verified. Mounted only then, so that the devices are read only while
 * the outcome needs them. A check that has not settled within
 * `OUTCOME_SETTLING_MS` (a row that stays unverified, keys still in conflict,
 * a list that does not come back) says it could not check.
 */
const OUTCOME_SETTLING_MS = 30_000;

function OtherDeviceOutcome({
  account,
  deviceId,
  deviceKey,
  name,
  onProven,
}: {
  account: string;
  deviceId: string | undefined;
  deviceKey: string | undefined;
  name: string;
  /** Told whether the device is proven verified, as it is shown. */
  onProven: (proven: boolean) => void;
}) {
  const list = useStreamValue('devices', {}, account);
  const ready = useStreamStatus('devices', {}, account) === 'ready' && list?.status === 'ready';
  const row = ready ? list.devices.find((device) => device.deviceId === deviceId) : undefined;
  const sameKeys = deviceKey !== undefined && row?.ed25519Key === deviceKey;
  // Decided only on a list read now; once a read list proved the device
  // verified, a recheck of the list keeps saying so until the next read
  // answers, and an answer that says otherwise replaces it at once.
  const proven = ready ? !!row && sameKeys && deviceVerification(row) === true : undefined;
  const [kept, setKept] = useState(false);
  if (proven !== undefined && proven !== kept) setKept(proven);
  const [overdue, setOverdue] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setOverdue(true), OUTCOME_SETTLING_MS);
    return () => clearTimeout(timer);
  }, []);
  const verified = proven ?? kept;
  useEffect(() => onProven(verified), [onProven, verified]);
  if (verified) {
    return (
      <>
        <b>{name}</b> is verified. It can now receive the keys to your encrypted messages.
      </>
    );
  }
  const otherKeys = row?.ed25519Key !== undefined && row.ed25519Key !== deviceKey;
  const failed =
    overdue ||
    list?.status === 'error' ||
    (ready && !row) ||
    otherKeys ||
    row?.hasKeys === false ||
    row?.verificationError === true;
  return (
    <span role="status">
      {failed ? 'Could not check whether ' : 'Checking that '}
      <b>{name}</b> is verified{failed ? '.' : '…'}
    </span>
  );
}

/** The verification under way of the account around it; with `named`, says whose it is. */
export function AccountVerification({ named }: { named: boolean }) {
  const account = useAccount();
  const verification = useStreamValue('verification', {}, account) ?? undefined;
  // A verified device asks one other device, from Settings > Devices.
  // Who verifies whom, and Accept, rest on what is proven now; the end of a
  // verification shows this device's verification as last read, also while
  // it is checked again.
  const session = useSessionVerification(account);
  const verifiedHere = deviceVerification(session);
  const shown = useShownSessionVerification(account);
  const shownHere = deviceVerification(shown);
  const { status: messageKeys, progress, error: messageKeysError, partial } = useMessageKeys();
  const command = useCommand();
  const canScan = useCanScan();
  const [otherProven, setOtherProven] = useState(false);
  const [scanning, setScanning] = useState<string>();

  // The end of a verification is shown only to who saw it under way: the
  // stream keeps the last one, also for a tab that is opened later.
  const [seen, setSeen] = useState<string>();
  const [dismissed, setDismissed] = useState<string>();
  // Closed while under way: out of sight, not ended. Its end shows again.
  const [hidden, setHidden] = useState<string>();
  const flowId = verification?.flowId;
  // Asked for from its notification or from the mark beside the account.
  const asked = useAtomValue(openVerificationAtom);
  useEffect(() => {
    if (asked?.account === account) setHidden(undefined);
  }, [asked, account]);
  // The last action, with the verification it was for: what it waits for
  // and how it failed are shown only while that verification is, and Try
  // Again acts on it alone.
  const [last, setLast] = useState<{ action: Action; flow: string }>();
  // Another user, rather than another device of the account.
  const otherUser =
    verification && verification.otherUserId !== account ? verification.otherUserId : undefined;
  const live = !!verification && isLive(verification);
  // Whether this device was verified when it first showed the flow: then it
  // verifies the other device, else the other device verifies it.
  const [verifier, setVerifier] = useState<{ flowId: string; verified: boolean }>();
  useEffect(() => {
    if (flowId && live) setSeen(flowId);
  }, [flowId, live]);
  useEffect(() => {
    if (flowId && live && verifiedHere !== undefined && verifier?.flowId !== flowId) {
      setVerifier({ flowId, verified: verifiedHere });
    }
  }, [flowId, live, verifier, verifiedHere]);

  // A request that ran out before it was answered, perhaps while the app was
  // not running: the device that sent it is asked in turn, by this one if it
  // is verified, else with the others.
  const expired = verification?.expired === true;
  const askedDevice =
    verification?.askedDevice ?? (expired && verifiedHere ? verification.otherDeviceId : undefined);
  const [state, act] = useAsyncCallback<void, unknown, [Action, string]>(
    useCallback(
      async (action, flow) => {
        setLast({ action, flow });
        if (action === 'again') {
          // Only the verification shown is given up; the backend refuses
          // if another one is under way now.
          const replaces = flow;
          if (otherUser) {
            await command('verification.requestUser', { userId: otherUser, canScan, replaces });
          } else if (askedDevice) {
            // A request sent to one device is asked of it again, alone.
            await command('crypto.requestDeviceVerification', {
              deviceId: askedDevice,
              canScan,
              replaces,
            });
          } else await command('verification.request', { canScan, replaces });
          return;
        }
        if (action === 'accept') await command('verification.accept', { flowId: flow, canScan });
        if (action === 'emoji') await command('verification.startSas', { flowId: flow });
        if (action === 'confirm') await command('verification.confirm', { flowId: flow });
        if (action === 'cancel' || action === 'mismatch') {
          await command('verification.cancel', { flowId: flow, mismatch: action === 'mismatch' });
        }
      },
      [command, otherUser, askedDevice, canScan]
    )
  );
  // What the last action did, if it was for the verification shown.
  const actedHere = !!flowId && last?.flow === flowId;
  const busy = actedHere && state.status === AsyncStatus.Loading;
  // The failure is shown from the state.
  const run = (action: Action) => {
    if (flowId) act(action, flowId).catch(() => undefined);
  };
  // Each code the camera reads is handed over once, one at a time.
  const tried = useRef<string>(undefined);
  // The code last handed over, which a failed answer to it is sent for again.
  const lastScan = useRef<number[]>(undefined);
  const [scanned, setScanned] = useState<string>();
  const [scanState, scan] = useAsyncCallback<void, unknown, [string, number[]]>(
    useCallback(
      async (flow, data) => {
        setScanned(flow);
        await command('verification.scan', { flowId: flow, data });
      },
      [command]
    )
  );
  const handleScan = useCallback(
    (data: number[]) => {
      if (!flowId) return;
      const key = `${flowId}:${data.join(',')}`;
      if (tried.current === key) return;
      tried.current = key;
      lastScan.current = data;
      scan(flowId, data).catch(() => undefined);
    },
    [flowId, scan]
  );

  if (!verification || !flowId || dismissed === flowId) return null;
  if (!live && !expired && seen !== flowId) return null;
  if (hidden === flowId && live) {
    return (
      <Box
        style={{
          position: 'fixed',
          right: `calc(var(--safe-area-right) + ${config.space.S400})`,
          bottom: `calc(var(--safe-area-bottom) + ${config.space.S400})`,
          zIndex: 1,
        }}
      >
        <Button
          variant="Primary"
          radii="Pill"
          onClick={() => setHidden(undefined)}
          data-testid="verification-reopen"
        >
          <Text size="B400">Verification in Progress</Text>
        </Button>
      </Box>
    );
  }
  const failed = actedHere && state.status === AsyncStatus.Error;
  // A scan that failed: a code that could not be used, or one whose answer
  // did not reach the other side, which stays taken and can be answered
  // again. A cancel after it still shows the dialog.
  const scanFailed = scanned === flowId && scanState.status === AsyncStatus.Error;
  const answering = scanned === flowId && scanState.status === AsyncStatus.Loading;
  // Turned down or given up here: there is nothing to tell the user. Keys
  // that did not match are told, whichever side noticed, and so is an end
  // that came by itself here, such as taking too long, or a cancel that may
  // not have reached the other side.
  if (
    verification.phase === 'cancelled' &&
    verification.cancelledHere &&
    !verification.keysMismatched &&
    !verification.cancelReason &&
    !failed &&
    !scanFailed
  )
    return null;

  const { phase, incoming, qrCode } = verification;
  const verifiesOtherDevice =
    !otherUser && verifier?.verified === true && verifier.flowId === flowId;
  const checkingRole = !otherUser && verifiedHere === undefined;
  const shownCheckingRole = !otherUser && shownHere === undefined;
  const waitingForTrust =
    shownCheckingRole ||
    (!shownHere && (shown?.identityReplaced || (!otherUser && !verifiesOtherDevice)));
  const scannedCode = verification.scanned;
  const scannerOpen = scanning === flowId && phase === 'ready' && verification.canScan;
  const other = otherUser ?? otherDeviceLabel(verification);
  let waitingText: React.ReactNode = 'Waiting for this device to be verified…';
  if (shownCheckingRole) waitingText = verificationCheckDescription(shown?.verificationError);
  else if (shown?.identityReplaced) waitingText = IDENTITY_REPLACED_NOTICE;
  const dismiss = () => {
    setDismissed(flowId);
    // Told until it is closed, also by the next run of the app.
    if (expired) command('verification.cancel', { flowId, mismatch: false }).catch(() => undefined);
  };
  // Closing only takes the dialog out of sight: the verification goes on,
  // and Cancel or Decline end it.
  const close = () => {
    if (live) setHidden(flowId);
    else dismiss();
  };
  const cancel = () => run('cancel');
  // The same answer goes again; the other side takes it once. The backend
  // keeps the scanned code, so any view of the verification can ask.
  const answerAgain = () => {
    scan(flowId, lastScan.current ?? []).catch(() => undefined);
  };
  // Told by the backend, so that every tab showing the verification offers
  // to send the answer again, not only the one that scanned.
  const answerFailed = !answering && verification.answerFailed;
  // Until the other side's answer is in, the user can still stop; once the
  // result is being stored, the backend ends nothing.
  const cancelButton = (
    <Actions>
      <Button variant="Secondary" fill="Soft" disabled={busy} onClick={cancel}>
        <Text size="B400">Cancel</Text>
      </Button>
    </Actions>
  );

  const error = failed ? state.error : undefined;
  const unreached =
    error instanceof BackendError && (error.code === 'network' || error.code === 'matrix');
  const failure = failed && (
    <Box direction="Column" gap="200" data-testid="verification-failure">
      <Text size="T200" style={{ color: color.Critical.Main }}>
        <b>
          {unreached && `Could not reach ${otherUser ? other : 'the other device'}. `}
          {error instanceof Error ? error.message : 'Unexpected Error!'}
        </b>
      </Text>
      {last && (
        <Button variant="Secondary" fill="Soft" disabled={busy} onClick={() => run(last.action)}>
          <Text size="B400">Try Again</Text>
        </Button>
      )}
    </Box>
  );
  // The scanner stays open after a failed scan; the same code is read
  // again only once the user asks.
  const scanFailure = scannerOpen && scanFailed && (
    <Box direction="Column" gap="200" data-testid="verification-scan-failure">
      <Text size="T200" style={{ color: color.Critical.Main }}>
        <b>
          {scanState.error instanceof BackendError && scanState.error.code === 'bad_request'
            ? 'That is not the code of this verification.'
            : 'The code could not be used. Try again, or compare emoji instead.'}
        </b>
      </Text>
      <Button
        variant="Secondary"
        fill="Soft"
        onClick={() => {
          tried.current = undefined;
        }}
        data-testid="verification-scan-again"
      >
        <Text size="B400">Scan Again</Text>
      </Button>
    </Box>
  );
  // Both sides are in, and a QR code can be shown or scanned: the user picks.
  const choosing = phase === 'ready' && (!!qrCode || verification.canScan);
  const waiting = (text: React.ReactNode) => (
    <Box alignItems="Center" gap="300">
      <Spinner size="200" variant="Secondary" />
      <Text size="T300">{text}</Text>
    </Box>
  );

  let scanAnswered: React.ReactNode = 'Sending your answer...';
  if (!answering) {
    scanAnswered = otherUser ? (
      <>
        The scan worked. Now <b>{other}</b> has to confirm.
      </>
    ) : (
      <>
        The scan worked. Now confirm on <b>{other}</b>.
      </>
    );
  }
  // What the phone's page draws above its text; what is compared or scanned
  // is its own picture.
  let picture: Pick<RecoveryDialogProps, 'icon' | 'tone'> = { icon: null };
  if (phase === 'requested' || (phase === 'ready' && !choosing)) picture = {};
  else if (phase === 'done') {
    const proven = !waitingForTrust && (!verifiesOtherDevice || otherProven);
    picture = proven ? { icon: Icons.Check, tone: 'Success' } : {};
  } else if (phase === 'cancelled' && (expired || verification.endedElsewhere)) picture = {};
  else if (phase === 'deviceOnly' || phase === 'cancelled') {
    picture = {
      icon: Icons.Warning,
      tone: verification.keysMismatched ? 'Critical' : 'Warning',
    };
  }

  return (
    <RecoveryDialog
      {...picture}
      title={
        // eslint-disable-next-line no-nested-ternary
        incoming && phase === 'requested'
          ? 'Verification Request'
          : otherUser
          ? 'Verify User'
          : 'Verify Device'
      }
      onClose={close}
      aboveClient
      testId="verification-dialog"
      phase={phase}
    >
      {named && (
        <Text size="T200" priority="300" data-testid="verification-account">
          For your account <b>{account}</b>
        </Text>
      )}
      {phase === 'requested' && incoming && (
        <>
          <Text size="T300">
            {otherUser ? (
              <>
                <b>{other}</b> asks to verify you. Accept if you know who they are, then compare
                what you both see with them in person or over a call you trust.
              </>
            ) : (
              (checkingRole && verificationCheckDescription(session?.verificationError)) ||
              (verifiedHere && (
                <>
                  <b>{other}</b> asks to be verified. Accept only if it is you who is logging in
                  there right now.
                </>
              )) || (
                <>
                  <b>{other}</b> asks to verify this device. Accept only if you asked for it there.
                </>
              )
            )}
          </Text>
          <Actions>
            <Button variant="Primary" disabled={busy || checkingRole} onClick={() => run('accept')}>
              <Text size="B400">Accept</Text>
            </Button>
            <Button variant="Secondary" fill="Soft" disabled={busy} onClick={cancel}>
              <Text size="B400">Decline</Text>
            </Button>
          </Actions>
        </>
      )}
      {phase === 'requested' && !incoming && (
        <>
          <Text size="T300">
            {otherUser ? (
              <>
                <b>{other}</b> is asked in your direct chat with them, and can accept in Dirac or
                another Matrix app.
              </>
            ) : (
              (checkingRole && verificationCheckDescription(session?.verificationError)) ||
              (verifiedHere &&
                'Accept the request on your other device, in Dirac or another Matrix app.') ||
              'Open Dirac, or another Matrix app, on a device of yours that is verified, and accept the request there.'
            )}
          </Text>
          {waiting(otherUser ? `Waiting for ${other}...` : 'Waiting for your other device...')}
          <Actions>
            <Button variant="Secondary" fill="Soft" disabled={busy} onClick={() => run('again')}>
              <Text size="B400">Ask Again</Text>
            </Button>
            <Button variant="Secondary" fill="Soft" disabled={busy} onClick={cancel}>
              <Text size="B400">Cancel</Text>
            </Button>
          </Actions>
        </>
      )}
      {phase === 'ready' && !choosing && waiting('Getting ready to compare...')}
      {choosing && (
        <>
          {qrCode && !scannerOpen && (
            <>
              <Text size="T300">
                Scan this code with <b>{other}</b>.
              </Text>
              <QrCodeView code={qrCode} />
            </>
          )}
          {scannerOpen && (
            <>
              <Text size="T300">
                Point the camera at the code <b>{other}</b> shows.
              </Text>
              <QrScanner onScan={handleScan} instead="compare emoji" />
              {scanState.status === AsyncStatus.Loading && waiting('Checking the code...')}
              {scanFailure}
            </>
          )}
          <Actions>
            {verification.canScan && !scannerOpen && (
              <Button
                variant="Primary"
                disabled={busy}
                onClick={() => setScanning(flowId)}
                data-testid="verification-scan"
              >
                <Text size="B400">{qrCode ? 'Scan Their Code Instead' : 'Scan Their Code'}</Text>
              </Button>
            )}
            {scannerOpen && qrCode && (
              <Button
                variant="Secondary"
                fill="Soft"
                disabled={busy}
                onClick={() => setScanning(undefined)}
              >
                <Text size="B400">Show My Code Instead</Text>
              </Button>
            )}
            <Button
              variant="Secondary"
              fill="Soft"
              disabled={busy}
              onClick={() => run('emoji')}
              data-testid="verification-emoji"
            >
              <Text size="B400">Compare Emoji Instead</Text>
            </Button>
            <Button variant="Secondary" fill="Soft" disabled={busy} onClick={cancel}>
              <Text size="B400">Cancel</Text>
            </Button>
          </Actions>
        </>
      )}
      {phase === 'compare' && scannedCode === 'ours' && (
        <>
          <Text size="T300">
            Does <b>{other}</b> {otherUser ? 'see' : 'show'} that the scan worked?
          </Text>
          <Actions>
            <Button variant="Primary" disabled={busy} onClick={() => run('confirm')}>
              <Text size="B400">Yes</Text>
            </Button>
            <Button variant="Critical" fill="Soft" disabled={busy} onClick={() => run('mismatch')}>
              <Text size="B400">No</Text>
            </Button>
            <Button variant="Secondary" fill="Soft" disabled={busy} onClick={cancel}>
              <Text size="B400">Cancel</Text>
            </Button>
          </Actions>
        </>
      )}
      {phase === 'confirmed' && scannedCode === 'ours' && waiting(`Finishing with ${other}...`)}
      {phase === 'confirmed' && scannedCode === 'theirs' && (
        <>
          {answerFailed ? (
            <Box direction="Column" gap="200" data-testid="verification-answer-failure">
              <Text size="T200" style={{ color: color.Critical.Main }}>
                <b>
                  {`Could not reach ${otherUser ? other : 'the other device'}. `}
                  {answerFailed}
                </b>
              </Text>
              <Button
                variant="Primary"
                onClick={answerAgain}
                data-testid="verification-answer-again"
              >
                <Text size="B400">Try Again</Text>
              </Button>
            </Box>
          ) : (
            waiting(scanAnswered)
          )}
          {cancelButton}
        </>
      )}
      {(phase === 'compare' || phase === 'confirmed') && !scannedCode && (
        <>
          <Text size="T300">
            Check that <b>{other}</b> shows the same, in the same order.
          </Text>
          <Emojis verification={verification} />
          {phase === 'compare' ? (
            <Actions>
              <Button variant="Primary" disabled={busy} onClick={() => run('confirm')}>
                <Text size="B400">They Match</Text>
              </Button>
              <Button
                variant="Critical"
                fill="Soft"
                disabled={busy}
                onClick={() => run('mismatch')}
              >
                <Text size="B400">They Do Not Match</Text>
              </Button>
              <Button variant="Secondary" fill="Soft" disabled={busy} onClick={cancel}>
                <Text size="B400">Cancel</Text>
              </Button>
            </Actions>
          ) : (
            <>
              {waiting(
                otherUser
                  ? `Waiting for ${other} to confirm...`
                  : 'Waiting for your other device to confirm...'
              )}
              {cancelButton}
            </>
          )}
        </>
      )}
      {phase === 'done' && (
        <>
          {waitingForTrust ? (
            <Text size="T300" role="status">
              {waitingText}
            </Text>
          ) : (
            <Text size="T300">
              {/* eslint-disable-next-line no-nested-ternary */}
              {otherUser ? (
                <>
                  <b>{other}</b> is verified.
                </>
              ) : verifiesOtherDevice ? (
                <OtherDeviceOutcome
                  account={account}
                  deviceId={verification.otherDeviceId}
                  deviceKey={verification.otherDeviceKey}
                  name={other}
                  onProven={setOtherProven}
                />
              ) : (
                messageKeysDescription(messageKeys, messageKeysError, partial)
              )}
            </Text>
          )}
          {!otherUser && !verifiesOtherDevice && shownHere && progress && (
            <BackupProgress {...progress} />
          )}
          <Actions>
            <Button variant="Primary" onClick={dismiss}>
              <Text size="B400">Done</Text>
            </Button>
          </Actions>
        </>
      )}
      {phase === 'deviceOnly' && (
        <>
          <Text size="T300" data-testid="verification-device-only">
            {notVouchedSummary(other, verification.deviceVerified)}
          </Text>
          <Text size="T300">{deviceOnlyAdvice(verification.deviceOnly)}</Text>
          <Actions>
            <Button variant="Primary" onClick={dismiss}>
              <Text size="B400">Close</Text>
            </Button>
          </Actions>
        </>
      )}
      {phase === 'cancelled' && verification.keysMismatched && (
        <>
          <Text size="T300">
            {otherUser
              ? `The keys of ${other} did not match the ones in the code, so the verification was stopped.`
              : 'The keys of the other device did not match the ones in the code, so the verification was stopped.'}
          </Text>
          <Text size="T300">
            Someone may be standing between you. Do not trust{' '}
            {otherUser ? 'this user' : 'that device'} until you know why, and try again in person.
          </Text>
          <Actions>
            <Button variant="Secondary" fill="Soft" onClick={dismiss}>
              <Text size="B400">Close</Text>
            </Button>
          </Actions>
        </>
      )}
      {phase === 'cancelled' && !verification.keysMismatched && verification.endedElsewhere && (
        <>
          <Text size="T300">{ENDED_ELSEWHERE[verification.endedElsewhere]}</Text>
          <Actions>
            <Button variant="Secondary" fill="Soft" onClick={dismiss}>
              <Text size="B400">Close</Text>
            </Button>
          </Actions>
        </>
      )}
      {phase === 'cancelled' && verification.crossed && (
        <>
          <Text size="T300" data-testid="verification-crossed">
            {otherUser
              ? `${other} may have answered on another device first. Start over?`
              : 'Another of your devices may have answered first. Start over?'}
          </Text>
          <Actions>
            <Button variant="Primary" disabled={busy} onClick={() => run('again')}>
              <Text size="B400">Ask Again</Text>
            </Button>
            <Button variant="Secondary" fill="Soft" onClick={dismiss}>
              <Text size="B400">Close</Text>
            </Button>
          </Actions>
        </>
      )}
      {phase === 'cancelled' && expired && (
        <>
          <Text size="T300" data-testid="verification-expired">
            <b>{other}</b>{' '}
            {verifiedHere
              ? 'asked to be verified, but the request ran out before you answered. If that was you, verify it now.'
              : 'asked to verify this device, but the request ran out before you answered.'}
          </Text>
          <Actions>
            <Button
              variant="Primary"
              disabled={busy || verifiedHere === undefined}
              onClick={() => run('again')}
            >
              <Text size="B400">{verifiedHere ? 'Verify' : 'Ask Again'}</Text>
            </Button>
            <Button variant="Secondary" fill="Soft" onClick={dismiss}>
              <Text size="B400">Close</Text>
            </Button>
          </Actions>
        </>
      )}
      {phase === 'cancelled' &&
        !expired &&
        !verification.keysMismatched &&
        !verification.endedElsewhere &&
        !verification.crossed && (
          <>
            <Text size="T300" data-testid="verification-cancelled">
              {/* eslint-disable-next-line no-nested-ternary */}
              {verification.cancelledHere
                ? 'The verification was canceled on this device.'
                : otherUser
                ? `The verification was canceled by ${other}, or took too long.`
                : 'The verification was canceled on the other device, or took too long.'}
            </Text>
            {verification.cancelReason && (
              <Text size="T200" priority="300">
                {verification.cancelReason}
              </Text>
            )}
            <Actions>
              {!incoming && (
                <Button variant="Primary" disabled={busy} onClick={() => run('again')}>
                  <Text size="B400">Ask Again</Text>
                </Button>
              )}
              <Button variant="Secondary" fill="Soft" onClick={dismiss}>
                <Text size="B400">Close</Text>
              </Button>
            </Actions>
          </>
        )}
      {failure}
    </RecoveryDialog>
  );
}

function VerificationOf({ named }: { named: boolean }) {
  const account = useAccount();
  const under = !!useStreamValue('verification', {}, account);
  // Known by the time a request comes: who verifies whom rests on it.
  useSessionVerification(account);
  // Most accounts never have one; from the first on, what was closed or seen
  // of them is remembered.
  const [had, setHad] = useState(under);
  if (under && !had) setHad(true);
  if (!had) return null;
  return (
    <MessageKeysProvider>
      <AccountVerification named={named} />
    </MessageKeysProvider>
  );
}

/**
 * The verification under way of each signed-in account, over whatever is
 * open: a request is for the user, not for the account they look at. One of
 * an account that is not open names it. `shown` is the open account; a
 * switch to another leaves the dialog as it is.
 */
export function DeviceVerification({
  accounts,
  shown,
}: {
  accounts: readonly AccountSummary[];
  shown?: string;
}) {
  return accounts.filter(showableAccount).map(({ account, signIn, slot }) => (
    <AccountProvider key={signIn ?? slot} account={account} signIn={signIn}>
      <VerificationOf named={account !== shown} />
    </AccountProvider>
  ));
}
