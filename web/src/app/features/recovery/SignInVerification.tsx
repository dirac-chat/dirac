import React, { useCallback, useEffect, useState } from 'react';
import { useAccount, useSessionVerification } from '../../../backend/hooks';
import { DamagedIdentityNotice, UnverifiedNotice, VerifyWithRecovery } from './RecoveryDialogs';
import { deviceVerification, recoveryNeed } from './recoveryNeed';
import { SignInPrompt, signInAsked, signInPrompt, signInToAsk } from './signInVerificationState';

// As long as the sidebar waits before it says a device without recovery is
// unverified: a new account gets its identity moments after its first
// sign-in, and is verified then.
const SETTLE_MS = 10_000;

/**
 * Asks a sign-in that made a new session to verify the device, once its
 * state is known, with the dialog the sidebar opens for the same need and a
 * way to go on unverified. Asked once per sign-in: a reload before the user
 * answered asks again, a session restored later does not. A device that is
 * verified is never asked, and one verified meanwhile sees it done.
 */
export function SignInVerification() {
  const account = useAccount();
  const session = useSessionVerification(account);
  const need = recoveryNeed(session);
  const proof = deviceVerification(session);
  const waiting = proof === undefined || need === 'unverified';

  const [settled, setSettled] = useState(false);
  useEffect(() => {
    setSettled(false);
    if (!waiting) return undefined;
    const timer = window.setTimeout(() => setSettled(true), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [account, waiting]);

  const decision = signInPrompt(session, need, settled);
  const deviceId = session?.deviceId;
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (open || !decision || deviceId === undefined) return;
    if (!signInToAsk(account, deviceId)) return;
    if (decision === 'none') signInAsked(account);
    else setOpen(true);
  }, [account, deviceId, decision, open]);

  // The dialog follows the need while the user has not acted on it (a
  // damaged identity is told only once it held for a while), and keeps the
  // last one through a moment the state is read again.
  const [shown, setShown] = useState<SignInPrompt>();
  const live = decision === 'none' ? undefined : decision;
  useEffect(() => {
    if (live) setShown(live);
  }, [live]);

  // Verified while asked: the sign-in is done with, whatever the dialog
  // still shows.
  const verified = proof === true;
  useEffect(() => {
    if (open && verified) signInAsked(account);
  }, [account, open, verified]);

  // Setting the identity up makes the device verified while the dialog
  // still shows the new key: it stays as it is from there.
  const [settingUp, setSettingUp] = useState(false);
  const close = useCallback(() => {
    signInAsked(account);
    setOpen(false);
  }, [account]);
  const damageResolved = useCallback(() => {
    setShown(undefined);
    setOpen(false);
  }, []);

  const kind = live ?? shown;
  if (!open || !kind) return null;
  if (settingUp || (kind === 'unverified' && !verified)) {
    return <UnverifiedNotice onClose={close} atSignIn onSetUp={() => setSettingUp(true)} />;
  }
  if (kind === 'damaged' && !verified)
    return <DamagedIdentityNotice onClose={close} onResolved={damageResolved} atSignIn />;
  // Shows the device verified once it is.
  return <VerifyWithRecovery onClose={close} onLater={close} />;
}
