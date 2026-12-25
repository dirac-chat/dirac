import React, {
  FormEventHandler,
  ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Box, Button, Icons, Input, Spinner, Text, color, config, toRem } from 'folds';
import { QrLogin } from '../../../backend/protocol.gen';
import { Actions } from '../../components/PhonePage';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { openExternalUrl } from '../../utils/desktop';
import { RecoveryDialog, RecoveryDialogProps } from '../recovery/RecoveryDialogs';
import { QrCodeView, QrScanner } from '../verification/qr';
import {
  QrMode,
  QrSide,
  checkDigits,
  pastTheCode,
  qrFailureMessage,
  qrModes,
  scansOn,
} from './qrSignIn';

/** What is read off one device and typed on the other, large enough to read across a table. */
function LargeCode({ children, testId }: { children: string; testId: string }) {
  return (
    <Box
      className={ContainerColor({ variant: 'SurfaceVariant' })}
      style={{ padding: config.space.S400, borderRadius: config.radii.R400 }}
      justifyContent="Center"
    >
      <Text
        as="span"
        data-testid={testId}
        style={{
          fontFamily: 'monospace',
          fontSize: toRem(36),
          lineHeight: toRem(44),
          letterSpacing: toRem(4),
          fontWeight: 600,
          userSelect: 'text',
        }}
      >
        {children}
      </Text>
    </Box>
  );
}

function Waiting({ children }: { children: ReactNode }) {
  return (
    <Box alignItems="Center" gap="300">
      <Spinner size="200" variant="Secondary" />
      <Text size="T300">{children}</Text>
    </Box>
  );
}

function Failure({ children }: { children: ReactNode }) {
  return (
    <Text size="T300" role="alert" data-testid="qr-failure" style={{ color: color.Critical.Main }}>
      <b>{children}</b>
    </Text>
  );
}

/** Where the number the other device shows is typed. */
function CheckCodeForm({ onCode }: { onCode: (digits: string) => Promise<void> }) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const [digits, setDigits] = useState('');
  const [sent, setSent] = useState(false);
  const [failure, setFailure] = useState<string>();
  const submit: FormEventHandler = (evt) => {
    evt.preventDefault();
    if (digits.length !== 2 || sent) return;
    setSent(true);
    setFailure(undefined);
    onCode(digits).catch((error: unknown) => {
      setSent(false);
      setFailure(error instanceof Error ? error.message : 'The number could not be checked.');
    });
  };
  return (
    <Box as="form" onSubmit={submit} direction="Column" gap="400" grow={phone ? 'Yes' : undefined}>
      <Text as="label" htmlFor="qr-check-code" size="T300">
        Enter the number your other device shows.
      </Text>
      <Input
        id="qr-check-code"
        data-testid="qr-check-input"
        value={digits}
        onChange={(evt: React.ChangeEvent<HTMLInputElement>) =>
          setDigits(checkDigits(evt.currentTarget.value))
        }
        readOnly={sent}
        autoFocus
        autoComplete="off"
        inputMode="numeric"
        size="500"
        variant={phone ? 'SurfaceVariant' : 'Background'}
        outlined
        style={{ fontFamily: 'monospace', fontSize: toRem(24), textAlign: 'center' }}
      />
      {failure && <Failure>{failure}</Failure>}
      <Actions>
        <Button
          type="submit"
          variant="Primary"
          disabled={digits.length !== 2 || sent}
          before={sent && <Spinner size="200" variant="Primary" fill="Solid" />}
        >
          <Text size="B400">Continue</Text>
        </Button>
      </Actions>
    </Box>
  );
}

const TITLE: Record<QrSide, string> = {
  new: 'Sign In with QR Code',
  signedIn: 'Link a New Device',
};

type QrSignInDialogProps = {
  side: QrSide;
  canShow: boolean;
  canScan: boolean;
  /** The sign-in this dialog started, as the backend tells of it. */
  state: QrLogin | undefined;
  /** The sign-in is over without a word from the backend on why. */
  error: string | undefined;
  /** Starts over: to show a code here, or with the one that was scanned. */
  onStart: (scanned?: number[]) => void;
  /** Ends what is under way; a later `onStart` begins anew. */
  onStop: () => void;
  onCode: (digits: string) => Promise<void>;
  onClose: () => void;
};

/**
 * A sign-in with a QR code as one of its two devices sees it: the code, or
 * the camera for the other's; a number carried from the device that scanned
 * to the one that showed; the approval on the homeserver's page, which the
 * device that is signed in opens; and the keys going over. A page of its own
 * on a phone, a dialog elsewhere.
 */
export function QrSignInDialog({
  side,
  canShow,
  canScan,
  state,
  error,
  onStart,
  onStop,
  onCode,
  onClose,
}: QrSignInDialogProps) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const modes = qrModes(canShow, canScan, phone);
  // As it opened, until the user picks: a camera found later is offered, and
  // takes nothing off the screen.
  const [mode, setMode] = useState(modes.first);
  const other: QrMode | undefined =
    modes.other && (mode === modes.other ? modes.first : modes.other);
  const [approving, setApproving] = useState<string>();

  // A code is made as soon as one is to be shown.
  const start = useRef(onStart);
  start.current = onStart;
  useEffect(() => {
    if (mode === 'show') start.current();
  }, [mode]);

  const phase = state?.phase;
  const failed = phase === 'failed' || error !== undefined;
  const failure = failed
    ? qrFailureMessage(side, state?.failure, state?.message ?? error)
    : undefined;
  const under = pastTheCode(phase);
  // The camera stays open until a code is taken: one that was not for this
  // is said beside it.
  const scanning = mode === 'scan' && !under && (!failed || scansOn(state?.failure));
  const busy = phase === 'starting';

  // Each code the camera reads is handed over once, one at a time.
  const tried = useRef<string>(undefined);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const handleScan = useCallback((data: number[]) => {
    const key = data.join(',');
    if (busyRef.current || tried.current === key) return;
    tried.current = key;
    start.current(data);
  }, []);

  const switchTo = (next: QrMode) => {
    tried.current = undefined;
    onStop();
    setMode(next);
  };
  const again = () => {
    tried.current = undefined;
    setApproving(undefined);
    if (mode === 'show') onStart();
    else onStop();
  };

  const where =
    side === 'new' ? (
      <>
        On a device where you’re already signed in, go to <b>Settings</b> →{' '}
        <b>Devices & Encryption</b> → <b>Link a new device</b> in Dirac. In another Matrix app, look
        for an option to link a device by QR code.
      </>
    ) : (
      <>
        On the new device, choose <b>Sign In with QR Code</b>.
      </>
    );

  let then = scanning
    ? 'Then point this camera at the code it shows.'
    : 'Then scan this code with it.';
  if (side === 'new') {
    then = scanning
      ? 'Then use this camera to scan the code on the other device.'
      : 'Then use the other device to scan this code.';
  }

  let picture: Pick<RecoveryDialogProps, 'icon' | 'tone'> = { icon: null };
  if (failed && !scanning) picture = { icon: Icons.Warning, tone: 'Warning' };
  else if (phase === 'done') picture = { icon: Icons.Check, tone: 'Success' };

  let body: ReactNode;
  if (failed && !scanning) {
    body = (
      <>
        <Failure>{failure ?? 'The sign-in was canceled.'}</Failure>
        <Actions>
          <Button variant="Primary" onClick={again} data-testid="qr-again">
            <Text size="B400">Start Again</Text>
          </Button>
        </Actions>
      </>
    );
  } else if (phase === 'enterCheckCode') {
    body = <CheckCodeForm key={state?.attempt} onCode={onCode} />;
  } else if (phase === 'showCheckCode' && state?.checkCode) {
    body = (
      <>
        <Text size="T300">Enter this number on your other device.</Text>
        <LargeCode testId="qr-check-code">{state.checkCode}</LargeCode>
      </>
    );
  } else if (phase === 'approve' && side === 'new') {
    body = (
      <>
        <Text size="T300">
          Approve the sign-in on your other device. If it asks for a code, enter this one.
        </Text>
        {state?.userCode && <LargeCode testId="qr-user-code">{state.userCode}</LargeCode>}
        <Waiting>Waiting for your approval…</Waiting>
      </>
    );
  } else if (phase === 'approve' && state?.approvalUrl) {
    const { approvalUrl } = state;
    body = (
      <>
        <Text size="T300">
          Approve the new device on your homeserver’s page. If it asks for a code, enter the one
          your new device shows.
        </Text>
        {approving === approvalUrl && <Waiting>Waiting for your approval…</Waiting>}
        <Actions>
          <Button
            variant="Primary"
            fill={approving === approvalUrl ? 'Soft' : 'Solid'}
            data-testid="qr-approve"
            onClick={() => {
              openExternalUrl(approvalUrl)
                .then((opened) => opened && setApproving(approvalUrl))
                .catch(() => undefined);
            }}
          >
            <Text size="B400">
              {approving === approvalUrl ? 'Open the Page Again' : 'Open the Page'}
            </Text>
          </Button>
        </Actions>
      </>
    );
  } else if (phase === 'finishing') {
    body = (
      <Waiting>
        {side === 'new' ? 'Getting your encryption keys…' : 'Sending your encryption keys…'}
      </Waiting>
    );
  } else if (phase === 'done') {
    body = (
      <>
        <Text size="T300">
          {side === 'new'
            ? 'You are signed in.'
            : 'Your new device is signed in and verified. It can read your encrypted messages.'}
        </Text>
        {side === 'signedIn' && (
          <Actions>
            <Button variant="Primary" onClick={onClose} data-testid="qr-done">
              <Text size="B400">Done</Text>
            </Button>
          </Actions>
        )}
      </>
    );
  } else if (mode === undefined) {
    body = <Text size="T300">No camera available to scan the code.</Text>;
  } else {
    body = (
      <>
        <Text size="T300">
          {where} {then}
        </Text>
        {side === 'signedIn' && (
          <Text size="T300">Link only a device of your own: it can read all your messages.</Text>
        )}
        {scanning && (
          <>
            <QrScanner onScan={handleScan} instead={other && 'show a code'} />
            {busy && <Waiting>Connecting to your other device…</Waiting>}
            {failure && <Failure>{failure}</Failure>}
          </>
        )}
        {!scanning &&
          (state?.code ? (
            <QrCodeView code={state.code} />
          ) : (
            // As tall as the code that takes its place.
            <Box
              style={{ minHeight: toRem(232) }}
              alignItems="Center"
              justifyContent="Center"
              data-testid="qr-code-loading"
            >
              <Spinner size="400" variant="Secondary" />
            </Box>
          ))}
        {other && (
          <Actions>
            <Button
              variant="Secondary"
              fill="Soft"
              onClick={() => switchTo(other)}
              data-testid="qr-other-way"
            >
              <Text size="B400">
                {other === 'scan' ? 'Scan a Code Instead' : 'Show a Code Instead'}
              </Text>
            </Button>
          </Actions>
        )}
      </>
    );
  }

  return (
    <RecoveryDialog
      {...picture}
      title={TITLE[side]}
      onClose={onClose}
      testId="qr-sign-in"
      phase={failed ? 'failed' : phase ?? (mode === 'scan' ? 'scan' : 'starting')}
    >
      {body}
    </RecoveryDialog>
  );
}
