import React, { FormEventHandler, useCallback, useRef, useState } from 'react';
import {
  Box,
  Button,
  Dialog,
  Input,
  Overlay,
  OverlayBackdrop,
  Spinner,
  Text,
  color,
  config,
} from 'folds';
import { useNavigate } from 'react-router-dom';
import { OverlayCenter } from '../../../components/OverlayCenter';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useAuthServer, useServerPending } from '../../../hooks/useAuthServer';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { useAppBackend } from '../../../components/BackendLoader';
import { PasswordInput } from '../../../components/password-input';
import { ConfirmPasswordMatch } from '../../../components/ConfirmPasswordMatch';
import { FieldError } from '../FiledError';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import { navigateAfterModalHistory } from '../../../hooks/useModalHistoryClose';
import {
  RESET_PASSWORD_STAGES,
  UiaQuestionOverlay,
  UiaStep,
  useUia,
} from '../../../components/uia';
import { BackendError } from '../../../../backend/client';
import { useAuthFlow } from '../authFlow';
import { useKeptFields } from '../keptFields';
import { useSentFrom } from '../useSentFrom';
import { DIALOG_START } from '../../../utils/dialogFocus';

export function ResetPasswordComplete({ email }: { email?: string }) {
  const server = useAuthServer();
  const flow = useAuthFlow();

  const navigate = useNavigate();

  const handleClick = () =>
    navigateAfterModalHistory(() => {
      navigate(flow.loginPath(server, email ? { email } : undefined));
    });

  return (
    <DrawerOrModal
      open
      desktopContent
      scope="password-reset-complete"
      label="Password reset complete"
      requestClose={handleClick}
    >
      <Dialog role="dialog" aria-modal aria-label="Password reset complete">
        <Box style={{ padding: config.space.S400 }} direction="Column" gap="400">
          <Text>Password has been reset successfully. Please login with your new password.</Text>
          <Button {...DIALOG_START} variant="Primary" onClick={handleClick}>
            <Text size="B400" as="span">
              Login
            </Text>
          </Button>
        </Box>
      </Dialog>
    </DrawerOrModal>
  );
}

/** What the homeserver said, as the form shows it. */
const failureText = (error: unknown, fallback: string): string => {
  if (error instanceof BackendError && error.errcode) return `${error.errcode}: ${error.message}`;
  return (error instanceof Error && error.message) || fallback;
};

type PasswordResetFormProps = {
  defaultEmail?: string;
};
/**
 * Resets the password through the backend: the homeserver mails a link to
 * the address, and the new password is set once the user has followed it.
 */
export function PasswordResetForm({ defaultEmail }: PasswordResetFormProps) {
  const server = useAuthServer();
  const backend = useAppBackend();
  const { account, server: lookedUpServer } = useServerInfo();
  const { question, run } = useUia(RESET_PASSWORD_STAGES);
  const [email, setEmail] = useState<string>();

  const [resetState, reset] = useAsyncCallback<boolean, unknown, [string, string]>(
    useCallback(
      async (address, newPassword) => {
        const done = await run(
          (onAsk) =>
            backend.client.request(
              'auth.resetPassword',
              { server: lookedUpServer, email: address, newPassword },
              account,
              { onAsk }
            ),
          {
            // A homeserver that asks for the password once the link was
            // followed gets the new one from the form, as before; asked
            // again, the user answers.
            given: (_, stage) =>
              stage === 'm.login.password' ? { stage, password: newPassword } : undefined,
          }
        );
        // Undefined when the user gave up waiting for the email.
        return done !== undefined;
      },
      [run, backend, lookedUpServer, account]
    )
  );
  const resetError = resetState.status === AsyncStatus.Error ? resetState.error : undefined;
  // Refused before the email went out: the address is what is wrong.
  const emailRefused =
    resetError instanceof BackendError &&
    (resetError.errcode?.startsWith('M_THREEPID') || resetError.errcode === 'M_BAD_JSON');

  const resetPending =
    resetState.status === AsyncStatus.Loading ||
    (resetState.status === AsyncStatus.Success && resetState.data);
  const letGoOfFocus = useSentFrom(!!resetPending);
  // Synchronous guard for rapid double-taps or keyboard submits before
  // `useAsyncCallback` commits `AsyncStatus.Loading`.
  const submittingRef = useRef(false);

  /** The form was sent with two passwords that are not the same. */
  const [passwordsDiffer, setPasswordsDiffer] = useState(false);
  // What was typed stays when another homeserver is picked.
  const keepFields = useKeptFields();
  // The homeserver shown is not found yet: nothing is sent.
  const serverPending = useServerPending();

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (submittingRef.current || resetPending || serverPending) return;
    const { emailInput, passwordInput, confirmPasswordInput } = evt.target as HTMLFormElement & {
      emailInput: HTMLInputElement;
      passwordInput: HTMLInputElement;
      confirmPasswordInput: HTMLInputElement;
    };

    const address = emailInput.value.trim();
    const password = passwordInput.value;
    if (!address) {
      emailInput.focus();
      return;
    }
    const differs = password !== confirmPasswordInput.value;
    setPasswordsDiffer(differs);
    if (differs) {
      confirmPasswordInput.focus();
      return;
    }
    setEmail(address);
    letGoOfFocus();
    submittingRef.current = true;
    reset(address, password).then(
      (completed) => {
        if (!completed) submittingRef.current = false;
      },
      () => {
        submittingRef.current = false;
      }
    );
  };

  return (
    <Box as="form" ref={keepFields} onSubmit={handleSubmit} direction="Inherit" gap="400">
      <Text size="T300" priority="400">
        Homeserver <strong>{server}</strong> will send you an email to let you reset your password.
      </Text>
      <Box direction="Column" gap="100">
        <Text as="label" htmlFor="auth-emailInput" size="L400">
          Email
        </Text>
        <Input
          defaultValue={defaultEmail}
          type="email"
          name="emailInput"
          id="auth-emailInput"
          autoComplete="email"
          variant="Background"
          size="500"
          disabled={resetPending}
          required
          outlined
        />
        {emailRefused && <FieldError message={failureText(resetError, 'Failed to send email.')} />}
      </Box>
      <ConfirmPasswordMatch initialValue>
        {(match, doMatch, passRef, confPassRef) => (
          <>
            <Box direction="Column" gap="100">
              <Text as="label" htmlFor="auth-passwordInput" size="L400">
                New Password
              </Text>
              <PasswordInput
                ref={passRef}
                onChange={doMatch}
                name="passwordInput"
                id="auth-passwordInput"
                autoComplete="new-password"
                variant="Background"
                size="500"
                disabled={resetPending}
                outlined
                required
              />
            </Box>
            <Box direction="Column" gap="100">
              <Text as="label" htmlFor="auth-confirmPasswordInput" size="L400">
                Confirm Password
              </Text>
              <PasswordInput
                ref={confPassRef}
                onChange={doMatch}
                name="confirmPasswordInput"
                id="auth-confirmPasswordInput"
                autoComplete="new-password"
                variant="Background"
                size="500"
                style={{ color: match ? undefined : color.Critical.Main }}
                disabled={resetPending}
                outlined
                required
              />
              {passwordsDiffer && !match && <FieldError message="The passwords do not match." />}
            </Box>
          </>
        )}
      </ConfirmPasswordMatch>
      {resetError !== undefined && !emailRefused && (
        <FieldError message={failureText(resetError, 'Failed to reset password.')} />
      )}

      <Button type="submit" variant="Primary" size="500" disabled={resetPending || serverPending}>
        <Text as="span" size="B500">
          Reset Password
        </Text>
      </Button>

      {resetState.status === AsyncStatus.Success && resetState.data && (
        <ResetPasswordComplete email={email} />
      )}

      {question && (
        <UiaQuestionOverlay question={question}>
          <Dialog data-testid="reset-password-stage">
            <Box style={{ padding: config.space.S400 }} direction="Column">
              <UiaStep question={question} action="sets your new password" email={email} />
            </Box>
          </Dialog>
        </UiaQuestionOverlay>
      )}

      <Overlay
        open={resetState.status === AsyncStatus.Loading && !question}
        backdrop={<OverlayBackdrop />}
      >
        <OverlayCenter>
          <Spinner variant="Secondary" size="600" />
        </OverlayCenter>
      </Overlay>
    </Box>
  );
}
