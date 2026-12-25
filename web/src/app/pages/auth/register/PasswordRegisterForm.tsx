import React, {
  ChangeEventHandler,
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useNavigate } from 'react-router-dom';
import { Box, Button, Checkbox, Dialog, Input, Text, color, config } from 'folds';
import { PasswordInput } from '../../../components/password-input';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useDeviceDisplayName } from '../../../hooks/useDeviceDisplayName';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { useAppBackend } from '../../../components/BackendLoader';
import { FieldError } from '../FiledError';
import { ConfirmPasswordMatch } from '../../../components/ConfirmPasswordMatch';
import { REGISTER_STAGES, UiaQuestionOverlay, UiaStep, useUia } from '../../../components/uia';
import { TERMS_UNAVAILABLE, termsConsent, termsPolicies } from '../../../components/uia/terms';
import type { JsonValue, Registered, UiaAnswer, UiaAsk } from '../../../../backend/protocol.gen';
import { getMxIdLocalPart, getMxIdServer } from '../../../utils/matrix';
import { AuthWaiting } from '../AuthWaiting';
import { useAuthFlow } from '../authFlow';
import { pendingAccountUsed, slotToSendOn, useLoginComplete } from '../login/loginUtil';
import { runOnSlot } from '../addAccountAttempt';
import {
  RegisterError,
  RegisterFailure,
  registerFailureMessage,
  toRegisterFailure,
} from './registerUtil';
import { accountSignedIn } from '../../../plugins/message-cache';
import { markSignIn } from '../../../features/recovery/signInVerificationState';
import { useKeptFields } from '../keptFields';
import { useLeaveAddress } from '../useLeaveAddress';
import { useHandOver } from '../leftLogin';
import { useSignInUnderWay } from '../signInUnderWay';
import { useSentFrom } from '../useSentFrom';
import { useServerPending } from '../../../hooks/useAuthServer';

const TOKEN = 'm.login.registration_token';
const TERMS = 'm.login.terms';
const RECAPTCHA = 'm.login.recaptcha';
const EMAIL = 'm.login.email.identity';

const hasStage = (flows: string[][], stage: string) => flows.some((flow) => flow.includes(stage));
const requiresStage = (flows: string[][], stage: string) =>
  flows.every((flow) => flow.includes(stage));

type RegisterFormInputs = {
  usernameInput: HTMLInputElement;
  passwordInput: HTMLInputElement;
  confirmPasswordInput: HTMLInputElement;
  tokenInput?: HTMLInputElement;
  emailInput?: HTMLInputElement;
  termsInput?: HTMLInputElement;
};

type FormData = {
  username: string;
  password: string;
  token?: string;
  email?: string;
  acceptedTerms?: string;
};

/** The stages the form has answers for, whose flow goes first. */
const pickStages = (flows: string[][], formData: FormData): string[] => {
  const picked: string[] = [];
  if (formData.token) picked.push(TOKEN);
  if (formData.email) picked.push(EMAIL);
  if (formData.acceptedTerms) picked.push(TERMS);
  if (hasStage(flows, RECAPTCHA)) picked.push(RECAPTCHA);
  return picked;
};

/** What a link to the page fills in. */
const GIVEN = ['username', 'email', 'token'];

type PasswordRegisterFormProps = {
  flows: string[][];
  params: { [key in string]: JsonValue };
  defaultUsername?: string;
  defaultEmail?: string;
  defaultRegisterToken?: string;
};
/**
 * Registers on the homeserver through the backend, which asks for each
 * stage the homeserver wants; the form's answers go without asking. The
 * new account is signed in at once.
 */
export function PasswordRegisterForm({
  flows,
  params,
  defaultUsername,
  defaultEmail,
  defaultRegisterToken,
}: PasswordRegisterFormProps) {
  const displayName = useDeviceDisplayName();
  const backend = useAppBackend();
  const { account, server } = useServerInfo();
  const { question, run } = useUia(REGISTER_STAGES);
  const { language } = navigator;
  const terms = termsPolicies({ params }, language);
  const { policies } = terms;
  const shownTerms = termsConsent(terms);

  const handOver = useHandOver();
  const [registerState, register] = useAsyncCallback<
    Registered | undefined,
    RegisterFailure,
    [FormData]
  >(
    useCallback(
      async (formData) => {
        const given = (ask: UiaAsk, stage: string): UiaAnswer | undefined => {
          if (stage === TOKEN && formData.token) return { stage, token: formData.token };
          if (
            stage === TERMS &&
            formData.acceptedTerms &&
            formData.acceptedTerms === termsConsent(termsPolicies(ask, language))
          ) {
            return { stage };
          }
          if (stage === EMAIL && formData.email && !ask.emailSentTo) {
            return { stage, sendTo: formData.email };
          }
          return undefined;
        };
        try {
          const target = await slotToSendOn(backend, account, server);
          const registered = await runOnSlot(
            backend,
            target,
            () =>
              run(
                (onAsk) =>
                  backend.client.request(
                    'auth.register',
                    {
                      server,
                      username: formData.username,
                      password: formData.password,
                      deviceName: displayName,
                    },
                    target,
                    { onAsk }
                  ),
                { picked: pickStages(flows, formData), given }
              ),
            (made) =>
              made?.signedIn && !made.switched && made.deviceId
                ? { userId: made.account, deviceId: made.deviceId }
                : undefined
          );
          if (!registered) return undefined;
          // Without a session, or when it switched to an account this device
          // has, the slot is still a blank login, for the login that follows.
          if (registered.signedIn && !registered.switched) {
            pendingAccountUsed();
            accountSignedIn(registered.account);
            markSignIn(registered.account, registered.deviceId);
          }
          if (registered.signedIn) handOver(registered);
          return registered;
        } catch (error) {
          throw toRegisterFailure(error);
        }
      },
      [run, backend, server, account, displayName, flows, language, handOver]
    )
  );
  const registerError =
    registerState.status === AsyncStatus.Error ? registerState.error : undefined;
  const registered = registerState.status === AsyncStatus.Success ? registerState.data : undefined;
  const switchFailure = useLoginComplete(
    registered?.signedIn
      ? { account: registered.account, switched: registered.switched }
      : undefined
  );
  const generalFailure = (registerError && registerFailureMessage(registerError)) || switchFailure;
  const registerPending =
    registerState.status === AsyncStatus.Loading ||
    (registered !== undefined && (!registered.signedIn || !switchFailure));
  const letGoOfFocus = useSentFrom(registerPending);
  const otherUnderWay = useSignInUnderWay(registerPending);
  // Synchronous guard for rapid double-taps or keyboard submits before
  // `useAsyncCallback` commits `AsyncStatus.Loading`.
  const submittingRef = useRef(false);
  useEffect(() => {
    if (switchFailure) submittingRef.current = false;
  }, [switchFailure]);
  // The homeserver made the account without logging in to it: the user logs
  // in to it next, with the username filled in.
  const navigate = useNavigate();
  const { loginPath } = useAuthFlow();
  useEffect(() => {
    if (!registered || registered.signedIn) return;
    const username = getMxIdLocalPart(registered.account);
    navigate(
      loginPath(getMxIdServer(registered.account) ?? server, username ? { username } : undefined),
      { replace: true }
    );
  }, [registered, navigate, server, loginPath]);

  /** The address the form was sent with, for the step that asks for one again. */
  const [email, setEmail] = useState<string>();
  /** The form was sent with two passwords that are not the same. */
  const [passwordsDiffer, setPasswordsDiffer] = useState(false);
  // What was typed stays when another homeserver is picked.
  const keepFields = useKeptFields();
  useLeaveAddress(GIVEN);
  // The homeserver shown is not found yet: nothing is sent.
  const serverPending = useServerPending();

  const handleSubmit: ChangeEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (submittingRef.current || registerPending || serverPending || otherUnderWay) return;
    const {
      usernameInput,
      passwordInput,
      confirmPasswordInput,
      emailInput,
      tokenInput,
      termsInput,
    } = evt.target as HTMLFormElement & RegisterFormInputs;
    const username = usernameInput.value.trim();
    const password = passwordInput.value;
    const differs = password !== confirmPasswordInput.value;
    setPasswordsDiffer(differs);
    if (differs) {
      confirmPasswordInput.focus();
      return;
    }
    if (!username) {
      usernameInput.focus();
      return;
    }
    const address = emailInput?.value.trim() || undefined;
    setEmail(address);
    letGoOfFocus();
    submittingRef.current = true;
    register({
      username,
      password,
      token: tokenInput?.value.trim() || undefined,
      email: address,
      acceptedTerms: termsInput?.checked ? shownTerms : undefined,
    }).then(
      (result) => {
        if (!result) submittingRef.current = false;
      },
      () => {
        submittingRef.current = false;
      }
    );
  };

  return (
    <>
      <Box as="form" ref={keepFields} onSubmit={handleSubmit} direction="Inherit" gap="400">
        <Box direction="Column" gap="100">
          <Text as="label" htmlFor="auth-usernameInput" size="L400">
            Username
          </Text>
          <Input
            variant="Background"
            defaultValue={defaultUsername}
            name="usernameInput"
            id="auth-usernameInput"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            size="500"
            disabled={registerPending}
            outlined
            required
          />
          {registerError?.errcode === RegisterError.UserTaken && (
            <FieldError message="This username is already taken." />
          )}
          {registerError?.errcode === RegisterError.UserInvalid && (
            <FieldError message="This username contains invalid characters." />
          )}
          {registerError?.errcode === RegisterError.UserExclusive && (
            <FieldError message="This username is reserved." />
          )}
        </Box>
        <ConfirmPasswordMatch initialValue>
          {(match, doMatch, passRef, confPassRef) => (
            <>
              <Box direction="Column" gap="100">
                <Text as="label" htmlFor="auth-passwordInput" size="L400">
                  Password
                </Text>
                <PasswordInput
                  ref={passRef}
                  onChange={doMatch}
                  name="passwordInput"
                  id="auth-passwordInput"
                  autoComplete="new-password"
                  variant="Background"
                  size="500"
                  disabled={registerPending}
                  outlined
                  required
                />
                {registerError?.errcode === RegisterError.PasswordWeak && (
                  <FieldError
                    message={
                      registerError.message !== RegisterError.PasswordWeak
                        ? registerError.message
                        : 'Choose a stronger password.'
                    }
                  />
                )}
                {registerError?.errcode === RegisterError.PasswordShort && (
                  <FieldError
                    message={
                      registerError.message !== RegisterError.PasswordShort
                        ? registerError.message
                        : 'Choose a longer password.'
                    }
                  />
                )}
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
                  disabled={registerPending}
                  outlined
                  required
                />
                {passwordsDiffer && !match && <FieldError message="The passwords do not match." />}
              </Box>
            </>
          )}
        </ConfirmPasswordMatch>
        {hasStage(flows, TOKEN) && (
          <Box direction="Column" gap="100">
            <Text as="label" htmlFor="auth-tokenInput" size="L400">
              {requiresStage(flows, TOKEN) ? 'Registration Token' : 'Registration Token (Optional)'}
            </Text>
            <Input
              variant="Background"
              defaultValue={defaultRegisterToken}
              name="tokenInput"
              id="auth-tokenInput"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              size="500"
              disabled={registerPending}
              required={requiresStage(flows, TOKEN)}
              outlined
            />
          </Box>
        )}
        {hasStage(flows, EMAIL) && (
          <Box direction="Column" gap="100">
            <Text as="label" htmlFor="auth-emailInput" size="L400">
              {requiresStage(flows, EMAIL) ? 'Email' : 'Email (Optional)'}
            </Text>
            <Input
              variant="Background"
              defaultValue={defaultEmail}
              name="emailInput"
              id="auth-emailInput"
              autoComplete="email"
              type="email"
              size="500"
              disabled={registerPending}
              required={requiresStage(flows, EMAIL)}
              outlined
            />
          </Box>
        )}
        {hasStage(flows, TERMS) && (
          <Box direction="Column" gap="200">
            {policies.length > 0 && (
              <Box alignItems="Center" gap="200">
                {terms.complete && (
                  <Checkbox
                    key={shownTerms}
                    name="termsInput"
                    aria-label="I accept the homeserver's terms"
                    size="300"
                    variant="Primary"
                    disabled={registerPending}
                    required
                  />
                )}
                <Text size="T300">
                  {terms.complete ? 'I accept the homeserver’s ' : 'Available policies: '}
                  {policies.map((policy, index) => (
                    <Fragment key={policy.id}>
                      {index > 0 && (index === policies.length - 1 ? ' and ' : ', ')}
                      <a href={policy.url} target="_blank" rel="noreferrer">
                        {policy.name}
                      </a>
                    </Fragment>
                  ))}
                  .
                </Text>
              </Box>
            )}
            {!terms.complete && <FieldError message={TERMS_UNAVAILABLE} />}
          </Box>
        )}
        {generalFailure && <FieldError message={generalFailure} />}

        <Button
          variant="Primary"
          size="500"
          type="submit"
          disabled={registerPending || serverPending || otherUnderWay}
        >
          <Text as="span" size="B500">
            Register
          </Text>
        </Button>
      </Box>
      {question && (
        <UiaQuestionOverlay question={question}>
          <Dialog
            data-testid="register-stage"
            data-round={question.round}
            data-busy={question.busy}
          >
            <Box style={{ padding: config.space.S400 }} direction="Column">
              <UiaStep question={question} action="creates your account" email={email} />
            </Box>
          </Dialog>
        </UiaQuestionOverlay>
      )}
      {registerPending && !question && <AuthWaiting label="Creating your account" />}
    </>
  );
}
