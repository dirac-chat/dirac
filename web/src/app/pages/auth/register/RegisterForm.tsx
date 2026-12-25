import React, { FormEvent, useCallback, useMemo, useRef, useState } from 'react';
import { Box } from 'folds';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { RegisterFlows, RegisterParams } from '../../../../backend/protocol.gen';
import { useAppBackend } from '../../../components/BackendLoader';
import { REGISTER_STAGES, useUia } from '../../../components/uia';
import { termsConsent, termsPolicies } from '../../../components/uia/terms';
import { useAlive } from '../../../hooks/useAlive';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useServerPending } from '../../../hooks/useAuthServer';
import { useDeviceDisplayName } from '../../../hooks/useDeviceDisplayName';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { getMxIdLocalPart, getMxIdServer } from '../../../utils/matrix';
import { useAuthFlow } from '../authFlow';
import { AuthWaiting } from '../AuthWaiting';
import { AS_TYPED, Problem, Submit, TextField, goTo } from '../formParts';
import { useKeptFields } from '../keptFields';
import { useHandOver } from '../leftLogin';
import { useLoginComplete } from '../login/loginUtil';
import { NewPasswordFields, useNewPassword } from '../newPassword';
import { useSignInUnderWay } from '../signInUnderWay';
import { StepOverForm } from '../StepOverForm';
import { useLeaveAddress } from '../useLeaveAddress';
import { useSending } from '../useSending';
import { AcceptTerms } from './AcceptTerms';
import {
  GivenUpFront,
  Need,
  RegisterOutcome,
  answerFromForm,
  formNeeds,
  preparedStages,
  register,
  registerProblem,
} from './registration';

const FROM_LINK = ['username', 'email', 'token'];

const labelOf = (label: string, need: Need): string =>
  need === 'always' ? label : `${label} (Optional)`;

/** Makes an account at the homeserver looked up, whose `flows` say what it wants for one. */
export function RegisterForm({ flows, params }: Pick<RegisterFlows, 'flows' | 'params'>) {
  const backend = useAppBackend();
  const { server, account } = useServerInfo();
  const flow = useAuthFlow();
  const navigate = useNavigate();
  const deviceName = useDeviceDisplayName();
  const held = useServerPending();
  const keptFields = useKeptFields();
  const handOver = useHandOver();
  const alive = useAlive();
  const [search] = useSearchParams();
  useLeaveAddress(FROM_LINK);

  const needs = formNeeds(flows);
  const terms = useMemo(() => termsPolicies({ params }, navigator.language), [params]);
  const consent = needs.terms ? termsConsent(terms) : undefined;
  /** The documents accepted: with any other, nothing is. */
  const [acceptedTerms, setAcceptedTerms] = useState<string>();

  const { question, run } = useUia(REGISTER_STAGES);
  const [registration, send] = useAsyncCallback<
    RegisterOutcome | undefined,
    unknown,
    [RegisterParams, GivenUpFront]
  >(
    useCallback(
      async (sent, given) => {
        const outcome = await run((onAsk) => register(backend, account, sent, onAsk), {
          picked: preparedStages(flows, given),
          given: (ask, stage) => answerFromForm(ask, stage, given, navigator.language),
        });
        if (outcome?.login) handOver(outcome.login);
        else if (outcome && alive()) {
          // Made without signing in to it: that is done next, in this page's place.
          const { made } = outcome;
          navigate(
            flow.loginPath(getMxIdServer(made) ?? server, {
              username: getMxIdLocalPart(made) ?? made,
            }),
            { replace: true }
          );
        }
        return outcome;
      },
      [run, backend, account, flows, handOver, alive, navigate, flow, server]
    )
  );
  const outcome = registration.status === AsyncStatus.Success ? registration.data : undefined;
  const notOpened = useLoginComplete(outcome?.login);
  // Until the app opens; given up, there is no outcome.
  const pending = registration.status === AsyncStatus.Loading || (!!outcome && !notOpened);
  const startSending = useSending(pending);
  const otherUnderWay = useSignInUnderWay(pending);
  const problem =
    registration.status === AsyncStatus.Error ? registerProblem(registration.error) : undefined;
  const problemOf = (field: 'username' | 'password') =>
    problem?.field === field ? problem.words : undefined;

  const username = useRef<HTMLInputElement>(null);
  const token = useRef<HTMLInputElement>(null);
  const email = useRef<HTMLInputElement>(null);
  const newPassword = useNewPassword();
  const onSubmit = (evt: FormEvent) => {
    evt.preventDefault();
    if (held || pending || otherUnderWay) return;
    const password = newPassword.agreed();
    if (password === undefined) return;
    const name = username.current?.value.trim();
    if (!name) {
      goTo(username.current);
      return;
    }
    if (!startSending()) return;
    send(
      { server, username: name, password, deviceName },
      {
        token: token.current?.value.trim() || undefined,
        email: email.current?.value.trim() || undefined,
        terms: consent !== undefined && acceptedTerms === consent ? consent : undefined,
      }
    );
  };

  const general = notOpened ?? (problem && !problem.field ? problem.words : undefined);
  return (
    <>
      <Box as="form" ref={keptFields} onSubmit={onSubmit} direction="Column" gap="400">
        <TextField
          {...AS_TYPED}
          ref={username}
          name="usernameInput"
          label="Username"
          autoComplete="username"
          required
          disabled={pending}
          defaultValue={search.get('username') ?? ''}
          problem={problemOf('username')}
        />
        <NewPasswordFields
          fields={newPassword}
          label="Password"
          disabled={pending}
          problem={problemOf('password')}
        />
        {needs.token && (
          <TextField
            {...AS_TYPED}
            ref={token}
            name="tokenInput"
            label={labelOf('Registration Token', needs.token)}
            autoComplete="off"
            required={needs.token === 'always'}
            disabled={pending}
            defaultValue={search.get('token') ?? ''}
          />
        )}
        {needs.email && (
          <TextField
            ref={email}
            name="emailInput"
            label={labelOf('Email', needs.email)}
            type="email"
            autoComplete="email"
            required={needs.email === 'always'}
            disabled={pending}
            defaultValue={search.get('email') ?? ''}
          />
        )}
        {needs.terms && (
          <AcceptTerms
            terms={terms}
            accepted={consent !== undefined && acceptedTerms === consent}
            onAccept={(accepted) => setAcceptedTerms(accepted ? consent : undefined)}
            disabled={pending}
          />
        )}
        {general && <Problem>{general}</Problem>}
        <Submit disabled={pending || held || otherUnderWay}>Register</Submit>
        {pending && !question && <AuthWaiting label="Creating your account" />}
      </Box>
      {question && (
        <StepOverForm
          question={question}
          testId="register-stage"
          action="creates your account"
          email={email.current?.value.trim() || undefined}
        />
      )}
    </>
  );
}
