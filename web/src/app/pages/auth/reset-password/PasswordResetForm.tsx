import React, { FormEvent, useCallback, useRef, useState } from 'react';
import { Box, Button, Dialog, Text, config } from 'folds';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { AskHandler } from '../../../../backend/client';
import { useAppBackend } from '../../../components/BackendLoader';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import { RESET_PASSWORD_STAGES, useUia } from '../../../components/uia';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useAuthServer, useServerPending } from '../../../hooks/useAuthServer';
import { navigateAfterModalHistory } from '../../../hooks/useModalHistoryClose';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { DIALOG_START } from '../../../utils/dialogFocus';
import { useAuthFlow } from '../authFlow';
import { AuthWaiting } from '../AuthWaiting';
import { Problem, Submit, TextField, goTo } from '../formParts';
import { useKeptFields } from '../keptFields';
import { usablePendingAccount } from '../login/loginUtil';
import { NewPasswordFields, useNewPassword } from '../newPassword';
import { StepOverForm } from '../StepOverForm';
import { useLeaveAddress } from '../useLeaveAddress';
import { useSending } from '../useSending';
import { doubtReset, resetIsDoubtful, resetWentThrough } from './doubtfulReset';
import { ResetAttempt, mayHaveChanged, resetProblem } from './resetProblem';

const FROM_LINK = ['email'];
const DONE = 'Password reset complete';

/** The new password holds: however this is closed, signing in with it comes next. */
export function ResetPasswordComplete({ email }: { email?: string }) {
  const server = useAuthServer();
  const flow = useAuthFlow();
  const navigate = useNavigate();
  const left = useRef(false);
  const toSignIn = () =>
    // On a phone the sheet has an entry of its own in the history, which goes first.
    navigateAfterModalHistory(() => {
      if (left.current) return;
      left.current = true;
      navigate(flow.loginPath(server, email ? { email } : undefined));
    });
  return (
    <DrawerOrModal
      open
      requestClose={toSignIn}
      scope="password-reset-complete"
      label={DONE}
      desktopContent
    >
      <Dialog variant="Surface" role="dialog" aria-modal aria-label={DONE}>
        <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
          <Text>Sign in with your new password.</Text>
          <Button {...DIALOG_START} type="button" variant="Primary" onClick={toSignIn}>
            <Text as="span" size="B400">
              Sign In
            </Text>
          </Button>
        </Box>
      </Dialog>
    </DrawerOrModal>
  );
}

type NewPasswordFor = { email: string; newPassword: string };

/** Sets a new password for the account with an email address, once its owner followed a link. */
export function PasswordResetForm() {
  const backend = useAppBackend();
  const { server, account } = useServerInfo();
  const held = useServerPending();
  const keptFields = useKeptFields();
  const [search] = useSearchParams();
  useLeaveAddress(FROM_LINK);

  const { question, run } = useUia(RESET_PASSWORD_STAGES);
  const [attempt, setAttempt] = useState<ResetAttempt>({ sent: false, doubted: false });
  const [reset, send] = useAsyncCallback<string | undefined, unknown, [NewPasswordFor]>(
    useCallback(
      async (sent) => {
        const { email, newPassword } = sent;
        const doubted = resetIsDoubtful(server, email);
        /** The password is on its way with an answer; the next question says it was not taken. */
        let passwordSent = false;
        const resetting = run(
          async (onAsk) => {
            const slot = await usablePendingAccount(backend, account, server);
            const params = { server, ...sent };
            const asked: AskHandler = async (ask, signal) => {
              passwordSent = false;
              const answer = await onAsk(ask, signal);
              // One that has the email sent goes without the password.
              passwordSent = answer !== null && !('sendTo' in answer);
              return answer;
            };
            await backend.client.request('auth.resetPassword', params, slot, { onAsk: asked });
            // All that is needed of it from here on: the password is not kept.
            return email;
          },
          {
            // Some homeservers ask for a password after the link, and mean the new one.
            given: (_, stage) =>
              stage === 'm.login.password' ? { stage, password: newPassword } : undefined,
          }
        );
        try {
          const address = await resetting;
          if (address !== undefined) resetWentThrough(server, email);
          else if (passwordSent) doubtReset(server, email);
          return address;
        } catch (error) {
          if (mayHaveChanged(error, passwordSent)) doubtReset(server, email);
          setAttempt({ sent: passwordSent, doubted });
          throw error;
        }
      },
      [run, backend, account, server]
    )
  );
  const doneFor = reset.status === AsyncStatus.Success ? reset.data : undefined;
  const pending = reset.status === AsyncStatus.Loading;
  const startSending = useSending(pending);
  const problem =
    reset.status === AsyncStatus.Error ? resetProblem(reset.error, attempt) : undefined;
  const problemOf = (field: 'email' | 'password') =>
    problem?.field === field ? problem.words : undefined;

  const email = useRef<HTMLInputElement>(null);
  const newPassword = useNewPassword();
  const disabled = pending || doneFor !== undefined;
  const onSubmit = (evt: FormEvent) => {
    evt.preventDefault();
    if (held || disabled) return;
    const address = email.current?.value.trim();
    if (!address) {
      goTo(email.current);
      return;
    }
    const password = newPassword.agreed();
    if (password === undefined || !startSending()) return;
    send({ email: address, newPassword: password });
  };

  return (
    <>
      <Box as="form" ref={keptFields} onSubmit={onSubmit} direction="Column" gap="400">
        <Text size="T300" priority="400">
          Homeserver <strong>{server}</strong> will send you an email to let you reset your
          password.
        </Text>
        <TextField
          ref={email}
          name="emailInput"
          label="Email"
          type="email"
          autoComplete="email"
          required
          disabled={disabled}
          defaultValue={search.get('email') ?? ''}
          problem={problemOf('email')}
        />
        <NewPasswordFields
          fields={newPassword}
          label="New Password"
          disabled={disabled}
          problem={problemOf('password')}
        />
        {problem && !problem.field && <Problem>{problem.words}</Problem>}
        <Submit disabled={disabled || held}>Reset Password</Submit>
        {pending && !question && <AuthWaiting label="Resetting your password" />}
      </Box>
      {question && (
        <StepOverForm
          question={question}
          testId="reset-password-stage"
          action="sets your new password"
          email={email.current?.value.trim() || undefined}
        />
      )}
      {doneFor !== undefined && <ResetPasswordComplete email={doneFor} />}
    </>
  );
}
