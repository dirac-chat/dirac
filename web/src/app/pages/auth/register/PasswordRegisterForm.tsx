import React, { ChangeEventHandler, Fragment, useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Box,
  Button,
  Checkbox,
  Dialog,
  Input,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Spinner,
  Text,
  color,
  config,
} from 'folds';
import { PasswordInput } from '../../../components/password-input';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useDeviceDisplayName } from '../../../hooks/useDeviceDisplayName';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { useAppBackend } from '../../../components/BackendLoader';
import { FieldError } from '../FiledError';
import { ConfirmPasswordMatch } from '../../../components/ConfirmPasswordMatch';
import { UIAFlowOverlay } from '../../../components/UIAFlowOverlay';
import { REGISTER_STAGES, UiaStep, termsPolicies, useUia } from '../../../components/uia';
import type { JsonValue, Registered, UiaAnswer } from '../../../../backend/protocol.gen';
import { getMxIdLocalPart, getMxIdServer } from '../../../utils/matrix';
import { getLoginPath, withSearchParam } from '../../pathUtils';
import { LoginPathSearchParams } from '../../paths';
import { pendingAccountUsed, usablePendingAccount, useLoginComplete } from '../login/loginUtil';
import {
  RegisterError,
  RegisterFailure,
  registerFailureMessage,
  toRegisterFailure,
} from './registerUtil';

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
  terms?: boolean;
};

/** The stages the form has answers for, whose flow goes first. */
const pickStages = (flows: string[][], formData: FormData): string[] => {
  const picked: string[] = [];
  if (formData.token) picked.push(TOKEN);
  if (formData.email) picked.push(EMAIL);
  if (formData.terms) picked.push(TERMS);
  if (hasStage(flows, RECAPTCHA)) picked.push(RECAPTCHA);
  return picked;
};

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
  const policies = termsPolicies({ params });

  const [registerState, register] = useAsyncCallback<
    Registered | undefined,
    RegisterFailure,
    [FormData]
  >(
    useCallback(
      async (formData) => {
        const given = (ask: { emailSentTo?: string }, stage: string): UiaAnswer | undefined => {
          if (stage === TOKEN && formData.token) return { stage, token: formData.token };
          if (stage === TERMS && formData.terms) return { stage };
          if (stage === EMAIL && formData.email && !ask.emailSentTo) {
            return { stage, sendTo: formData.email };
          }
          return undefined;
        };
        try {
          const target = await usablePendingAccount(backend, account, server);
          const registered = await run(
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
          );
          if (!registered) return undefined;
          // Without a session, or when it switched to an account this device
          // has, the slot is still a blank login, for the login that follows.
          if (registered.signedIn && !registered.switched) pendingAccountUsed();
          return registered;
        } catch (error) {
          throw toRegisterFailure(error);
        }
      },
      [run, backend, server, account, displayName, flows]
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
  // The homeserver made the account without logging in to it: the user logs
  // in to it next, with the username filled in.
  const navigate = useNavigate();
  useEffect(() => {
    if (!registered || registered.signedIn) return;
    const username = getMxIdLocalPart(registered.account);
    navigate(
      withSearchParam<LoginPathSearchParams>(
        getLoginPath(getMxIdServer(registered.account) ?? server),
        { username }
      ),
      { replace: true }
    );
  }, [registered, navigate, server]);

  const handleSubmit: ChangeEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (registerState.status === AsyncStatus.Loading) return;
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
    if (password !== confirmPasswordInput.value) return;
    if (!username) {
      usernameInput.focus();
      return;
    }
    register({
      username,
      password,
      token: tokenInput?.value.trim() || undefined,
      email: emailInput?.value.trim() || undefined,
      terms: termsInput?.checked,
    }).catch(() => undefined);
  };

  return (
    <>
      <Box as="form" onSubmit={handleSubmit} direction="Inherit" gap="400">
        <Box direction="Column" gap="100">
          <Text as="label" size="L400" priority="300">
            Username
          </Text>
          <Input
            variant="Background"
            defaultValue={defaultUsername}
            name="usernameInput"
            size="500"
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
                <Text as="label" size="L400" priority="300">
                  Password
                </Text>
                <PasswordInput
                  ref={passRef}
                  onChange={doMatch}
                  name="passwordInput"
                  variant="Background"
                  size="500"
                  outlined
                  required
                />
                {registerError?.errcode === RegisterError.PasswordWeak && (
                  <FieldError
                    message={
                      registerError.message !== RegisterError.PasswordWeak
                        ? registerError.message
                        : 'Weak Password. Password rejected by server please choosing more strong Password.'
                    }
                  />
                )}
                {registerError?.errcode === RegisterError.PasswordShort && (
                  <FieldError
                    message={
                      registerError.message !== RegisterError.PasswordShort
                        ? registerError.message
                        : 'Short Password. Password rejected by server please choosing more long Password.'
                    }
                  />
                )}
              </Box>
              <Box direction="Column" gap="100">
                <Text as="label" size="L400" priority="300">
                  Confirm Password
                </Text>
                <PasswordInput
                  ref={confPassRef}
                  onChange={doMatch}
                  name="confirmPasswordInput"
                  variant="Background"
                  size="500"
                  style={{ color: match ? undefined : color.Critical.Main }}
                  outlined
                  required
                />
              </Box>
            </>
          )}
        </ConfirmPasswordMatch>
        {hasStage(flows, TOKEN) && (
          <Box direction="Column" gap="100">
            <Text as="label" size="L400" priority="300">
              {requiresStage(flows, TOKEN) ? 'Registration Token' : 'Registration Token (Optional)'}
            </Text>
            <Input
              variant="Background"
              defaultValue={defaultRegisterToken}
              name="tokenInput"
              size="500"
              required={requiresStage(flows, TOKEN)}
              outlined
            />
          </Box>
        )}
        {hasStage(flows, EMAIL) && (
          <Box direction="Column" gap="100">
            <Text as="label" size="L400" priority="300">
              {requiresStage(flows, EMAIL) ? 'Email' : 'Email (Optional)'}
            </Text>
            <Input
              variant="Background"
              defaultValue={defaultEmail}
              name="emailInput"
              type="email"
              size="500"
              required={requiresStage(flows, EMAIL)}
              outlined
            />
          </Box>
        )}
        {hasStage(flows, TERMS) && policies.length > 0 && (
          <Box alignItems="Center" gap="200">
            <Checkbox name="termsInput" size="300" variant="Primary" required />
            <Text size="T300">
              I accept server{' '}
              {policies.length === 1 ? (
                <a href={policies[0].url} target="_blank" rel="noreferrer">
                  Terms and Conditions
                </a>
              ) : (
                policies.map((policy, index) => (
                  <Fragment key={policy.url}>
                    {index > 0 && (index === policies.length - 1 ? ' and ' : ', ')}
                    <a href={policy.url} target="_blank" rel="noreferrer">
                      {policy.name}
                    </a>
                  </Fragment>
                ))
              )}
              .
            </Text>
          </Box>
        )}
        {generalFailure && <FieldError message={generalFailure} />}
        <span data-spacing-node />
        <Button variant="Primary" size="500" type="submit">
          <Text as="span" size="B500">
            Register
          </Text>
        </Button>
      </Box>
      {question && (
        <UIAFlowOverlay
          currentStep={question.stage?.step ?? 1}
          stepCount={question.stage?.steps ?? 1}
          onCancel={() => question.answer(null)}
        >
          <Dialog
            data-testid="register-stage"
            data-round={question.round}
            data-busy={question.busy}
          >
            <Box style={{ padding: config.space.S400 }} direction="Column">
              <UiaStep question={question} action="creates your account" />
            </Box>
          </Dialog>
        </UIAFlowOverlay>
      )}
      {registerState.status === AsyncStatus.Loading && !question && (
        <Overlay open backdrop={<OverlayBackdrop />}>
          <OverlayCenter>
            <Spinner variant="Secondary" size="600" />
          </OverlayCenter>
        </Overlay>
      )}
    </>
  );
}
