import React, { useCallback, useEffect, useState } from 'react';
import { Box, Button, Spinner, Text, color, config, toRem } from 'folds';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useAccount, useCommand, useStreamValue } from '../../../backend/hooks';
import { Verification } from '../../../backend/protocol.gen';
import { RecoveryDialog } from '../recovery/RecoveryDialogs';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { isLive, otherDeviceLabel } from './verification';

type Action = 'accept' | 'confirm' | 'cancel' | 'mismatch' | 'again';

function Emojis({ verification }: { verification: Verification }) {
  const { emojis, decimals } = verification;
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
            style={{ width: toRem(64) }}
            direction="Column"
            alignItems="Center"
            gap="100"
          >
            <Text as="span" style={{ fontSize: toRem(32), lineHeight: toRem(40) }}>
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
export function DeviceVerification() {
  const account = useAccount();
  const verification = useStreamValue('verification', {}, account) ?? undefined;
  const command = useCommand();

  // The end of a verification is shown only to who saw it under way: the
  // stream keeps the last one, also for a tab that is opened later.
  const [seen, setSeen] = useState<string>();
  const [dismissed, setDismissed] = useState<string>();
  const flowId = verification?.flowId;
  // Another user, rather than another device of the account.
  const otherUser =
    verification && verification.otherUserId !== account ? verification.otherUserId : undefined;
  const live = !!verification && isLive(verification);
  useEffect(() => {
    if (flowId && live) setSeen(flowId);
  }, [flowId, live]);

  const [state, act] = useAsyncCallback<void, unknown, [Action]>(
    useCallback(
      async (action) => {
        if (action === 'again') {
          if (otherUser) await command('verification.requestUser', { userId: otherUser });
          else await command('verification.request', {});
          return;
        }
        if (!flowId) return;
        if (action === 'accept') await command('verification.accept', { flowId });
        if (action === 'confirm') await command('verification.confirm', { flowId });
        if (action === 'cancel' || action === 'mismatch') {
          await command('verification.cancel', { flowId, mismatch: action === 'mismatch' });
        }
      },
      [command, flowId, otherUser]
    )
  );
  const busy = state.status === AsyncStatus.Loading;
  // The failure is shown from the state.
  const run = (action: Action) => act(action).catch(() => undefined);

  if (!verification || !flowId || dismissed === flowId) return null;
  if (!live && seen !== flowId) return null;
  // Turned down or given up here: there is nothing to tell the user.
  if (verification.phase === 'cancelled' && verification.cancelledHere) return null;

  const { phase, incoming } = verification;
  const other = otherUser ?? otherDeviceLabel(verification);
  const dismiss = () => setDismissed(flowId);
  const close = () => {
    if (live) {
      // Leaving the dialog ends what it is about, on both devices.
      dismiss();
      run('cancel');
    } else dismiss();
  };

  const failure = state.status === AsyncStatus.Error && (
    <Text size="T200" style={{ color: color.Critical.Main }}>
      <b>{state.error instanceof Error ? state.error.message : 'Unexpected Error!'}</b>
    </Text>
  );
  const waiting = (text: string) => (
    <Box alignItems="Center" gap="300">
      <Spinner size="200" variant="Secondary" />
      <Text size="T300">{text}</Text>
    </Box>
  );

  return (
    <RecoveryDialog
      title={
        // eslint-disable-next-line no-nested-ternary
        incoming && phase === 'requested'
          ? 'Verification Request'
          : otherUser
          ? 'Verify User'
          : 'Verify Device'
      }
      onClose={busy ? undefined : close}
      testId="verification-dialog"
      phase={phase}
    >
      {phase === 'requested' && incoming && (
        <>
          <Text size="T300">
            {otherUser ? (
              <>
                <b>{other}</b> asks to verify you. Accept if you know who they are, then compare
                what you both see with them in person or over a call you trust.
              </>
            ) : (
              <>
                <b>{other}</b> asks to be verified. Accept only if it is you who is logging in there
                right now.
              </>
            )}
          </Text>
          <Box direction="Column" gap="200">
            <Button variant="Primary" disabled={busy} onClick={() => run('accept')}>
              <Text size="B400">Accept</Text>
            </Button>
            <Button variant="Secondary" fill="Soft" disabled={busy} onClick={close}>
              <Text size="B400">Decline</Text>
            </Button>
          </Box>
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
              'Open Dirac, or another Matrix app, on a device of yours that is verified, and accept the request there.'
            )}
          </Text>
          {waiting(otherUser ? `Waiting for ${other}...` : 'Waiting for your other device...')}
          <Box direction="Column" gap="200">
            <Button variant="Secondary" fill="Soft" disabled={busy} onClick={() => run('again')}>
              <Text size="B400">Ask Again</Text>
            </Button>
            <Button variant="Secondary" fill="Soft" disabled={busy} onClick={close}>
              <Text size="B400">Cancel</Text>
            </Button>
          </Box>
        </>
      )}
      {phase === 'ready' && waiting('Getting ready to compare...')}
      {(phase === 'compare' || phase === 'confirmed') && (
        <>
          <Text size="T300">
            Check that <b>{other}</b> shows the same, in the same order.
          </Text>
          <Emojis verification={verification} />
          {phase === 'compare' ? (
            <Box direction="Column" gap="200">
              <Button variant="Primary" disabled={busy} onClick={() => run('confirm')}>
                <Text size="B400">They Match</Text>
              </Button>
              <Button
                variant="Critical"
                fill="Soft"
                disabled={busy}
                onClick={() => {
                  dismiss();
                  run('mismatch');
                }}
              >
                <Text size="B400">They Do Not Match</Text>
              </Button>
            </Box>
          ) : (
            waiting(
              otherUser
                ? `Waiting for ${other} to confirm...`
                : 'Waiting for your other device to confirm...'
            )
          )}
        </>
      )}
      {phase === 'done' && (
        <>
          <Text size="T300">
            {/* eslint-disable-next-line no-nested-ternary */}
            {otherUser ? (
              <>
                <b>{other}</b> is verified.
              </>
            ) : incoming ? (
              <>
                <b>{other}</b> is verified. It can read your encrypted messages now.
              </>
            ) : (
              'This device is verified. Your encrypted messages become readable on it.'
            )}
          </Text>
          <Button variant="Primary" onClick={dismiss}>
            <Text size="B400">Done</Text>
          </Button>
        </>
      )}
      {phase === 'cancelled' && (
        <>
          <Text size="T300">
            {otherUser
              ? `The verification was cancelled by ${other}, or took too long.`
              : 'The verification was cancelled on the other device, or took too long.'}
          </Text>
          {verification.cancelReason && (
            <Text size="T200" priority="300">
              {verification.cancelReason}
            </Text>
          )}
          <Button variant="Secondary" fill="Soft" onClick={dismiss}>
            <Text size="B400">Close</Text>
          </Button>
        </>
      )}
      {failure}
    </RecoveryDialog>
  );
}
