import React, { FormEventHandler, useEffect, useState } from 'react';
import { Box, Button, Spinner, Text, color } from 'folds';
import { PasswordInput } from '../password-input';
import { isTauriApp, openExternalUrl } from '../../utils/desktop';
import type { UiaQuestion } from './useUia';

const STAGE_NAMES: Record<string, string> = {
  'm.login.sso': 'single sign-on',
  'm.login.recaptcha': 'a CAPTCHA',
  'm.login.terms': 'accepting its terms',
  'm.login.email.identity': 'a link sent to your email',
  'm.login.msisdn': 'a code sent to your phone',
  'm.login.registration_token': 'a registration token',
};

/** What the homeserver said was wrong with the last answer. */
const failureOf = (question: UiaQuestion): string | undefined => {
  const { error } = question.ask;
  if (!error) return undefined;
  if (question.stage?.stage === 'm.login.password' && error.errcode === 'M_FORBIDDEN') {
    return 'That is not your password.';
  }
  return error.message || error.errcode;
};

function Failure({ text }: { text: string | undefined }) {
  if (!text) return null;
  return (
    <Text size="T200" style={{ color: color.Critical.Main }}>
      <b>{text}</b>
    </Text>
  );
}

type FallbackStepProps = {
  question: UiaQuestion;
  url: string;
  action: string;
};
/** A stage done on the homeserver's own page, then confirmed here. */
function FallbackStep({ question, url, action }: FallbackStepProps) {
  const stage = question.stage?.stage ?? '';
  const [opened, setOpened] = useState<Window | true>();

  // The homeserver's page tells the window that opened it when it is done.
  useEffect(() => {
    if (!opened || opened === true) return undefined;
    const handleMessage = (evt: MessageEvent) => {
      if (evt.source === opened && evt.origin === new URL(url).origin && evt.data === 'authDone') {
        opened.close();
        question.answer({ stage: 'fallback' });
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [opened, url, question]);

  const open = () => {
    if (isTauriApp()) {
      // The system browser; it cannot tell the app when it is done.
      openExternalUrl(url).catch(() => undefined);
      setOpened(true);
      return;
    }
    setOpened(window.open(url, '_blank') ?? true);
  };

  const sso = stage === 'm.login.sso';
  return (
    <Box direction="Column" gap="400">
      <Text size="T300">
        {sso
          ? `Your homeserver asks you to confirm it is you with single sign-on before it ${action}.`
          : `Your homeserver asks for ${
              STAGE_NAMES[stage] ?? 'a step'
            } before it ${action}, on a page of its own.`}
      </Text>
      {opened && <Text size="T300">Once you are done there, come back and continue.</Text>}
      <Failure text={failureOf(question)} />
      {opened ? (
        <Button
          variant="Primary"
          disabled={question.busy}
          onClick={() => question.answer({ stage: 'fallback' })}
          before={question.busy && <Spinner size="200" variant="Primary" fill="Solid" />}
        >
          <Text size="B400">Continue</Text>
        </Button>
      ) : (
        <Button variant="Primary" disabled={question.busy} onClick={open}>
          <Text size="B400">{sso ? 'Continue with Single Sign-On' : 'Open the Page'}</Text>
        </Button>
      )}
    </Box>
  );
}

type UiaStepProps = {
  question: UiaQuestion;
  /** What the homeserver does once the user is through, as in "before it {action}". */
  action: string;
  /** The label of the button that sends a password. */
  submit: string;
};
/**
 * One stage of a homeserver's questions: the password, the homeserver's
 * own page for single sign-on and the stages the app has no form for, or
 * why none of its flows can be done here.
 */
export function UiaStep({ question, action, submit }: UiaStepProps) {
  const { stage, busy } = question;

  if (!stage) {
    const asked = Array.from(new Set(question.ask.flows.flat()))
      .map((name) => STAGE_NAMES[name] ?? name)
      .join(', ');
    return (
      <Box direction="Column" gap="400">
        <Text size="T300">
          {`Your homeserver asks for something Dirac cannot do before it ${action} (${asked}). Nothing was changed.`}
        </Text>
        <Button variant="Secondary" fill="Soft" onClick={() => question.answer(null)}>
          <Text size="B400">Close</Text>
        </Button>
      </Box>
    );
  }

  if (stage.fallback) {
    return <FallbackStep question={question} url={stage.fallback} action={action} />;
  }

  const handlePassword: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (busy) return;
    const input = (evt.target as HTMLFormElement).passwordInput as HTMLInputElement | undefined;
    if (input?.value) question.answer({ stage: 'm.login.password', password: input.value });
  };
  return (
    <Box as="form" onSubmit={handlePassword} direction="Column" gap="400">
      <Text size="T300">{`Your homeserver asks for your password before it ${action}.`}</Text>
      <Box direction="Column" gap="100">
        <Text size="L400">Password</Text>
        <PasswordInput name="passwordInput" size="400" autoFocus required readOnly={busy} />
        <Failure text={failureOf(question)} />
      </Box>
      <Button
        type="submit"
        variant="Critical"
        disabled={busy}
        before={busy && <Spinner size="200" variant="Critical" fill="Solid" />}
      >
        <Text size="B400">{submit}</Text>
      </Button>
    </Box>
  );
}
