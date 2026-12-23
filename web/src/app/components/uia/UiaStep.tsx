import React, {
  ComponentProps,
  FormEventHandler,
  Suspense,
  useEffect,
  useRef,
  useState,
  useId,
} from 'react';
import { Box, Button, Input, Spinner, Text, color } from 'folds';
import type ReCAPTCHAComponent from 'react-google-recaptcha';
import { PasswordInput } from '../password-input';
import {
  inAppUnavailable,
  openExternalUrl,
  pageInApp,
  pagesOpenInSystemBrowser,
} from '../../utils/desktop';
import { useLaunchProxy } from '../../hooks/useLaunchProxy';
import { ProxyChoice } from '../ProxyChoice';
import type { UiaQuestion } from './useUia';
import { TERMS_UNAVAILABLE, termsPolicies } from './terms';
import { homeserverReachedThroughServer } from '../../../backend/serverHost';
import { LazyPartBoundary, lazyPart } from '../lazy-part';

const ReCAPTCHA = lazyPart<ComponentProps<typeof ReCAPTCHAComponent>>(() =>
  import('react-google-recaptcha').then((module) => module.default)
);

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

/** Whether nothing has the focus: what had it went, or cannot be used any more. */
const focusLost = (): boolean =>
  !document.activeElement || document.activeElement === document.body;

function Failure({ text }: { text: string | undefined }) {
  if (!text) return null;
  return (
    <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
      <b>{text}</b>
    </Text>
  );
}

/** Keeps the focus while the homeserver answers: it is there still when it asks again. */
function BusyButton({
  question,
  label,
  onClick,
  whileBusy,
  submit,
}: {
  question: UiaQuestion;
  label: string;
  onClick?: () => void;
  /** Pressed while the homeserver answers already. */
  whileBusy?: () => void;
  submit?: boolean;
}) {
  return (
    <Button
      type={submit ? 'submit' : 'button'}
      variant="Primary"
      aria-disabled={question.busy}
      onClick={question.busy ? whileBusy : onClick}
      before={question.busy && <Spinner size="200" variant="Primary" fill="Solid" />}
    >
      <Text size="B400">{label}</Text>
    </Button>
  );
}

type FallbackStepProps = {
  question: UiaQuestion;
  url: string;
  action: string;
};
/**
 * Calls `onReturn` once after `opened` counts up, as the user who went to the
 * page opened comes back to this one: the tab shows again, or the window has
 * the focus again.
 */
const useReturn = (opened: number, onReturn: () => void): void => {
  const latest = useRef(onReturn);
  latest.current = onReturn;
  useEffect(() => {
    if (opened === 0) return undefined;
    const listening = new AbortController();
    let away = document.visibilityState !== 'visible' || !document.hasFocus();
    const changed = (evt: Event) => {
      if (evt.type === 'blur' || document.visibilityState !== 'visible') {
        away = true;
      } else if (away) {
        listening.abort();
        latest.current();
      }
    };
    window.addEventListener('blur', changed, { signal: listening.signal });
    window.addEventListener('focus', changed, { signal: listening.signal });
    document.addEventListener('visibilitychange', changed, { signal: listening.signal });
    return () => listening.abort();
  }, [opened]);
};

/**
 * A stage done on the homeserver's own page, then confirmed here: the page
 * has no way to this one, so it cannot tell that it is done. With a proxy
 * set in the desktop app, which the browser does not use, the user may open
 * the page in a window of the app instead, as for signing in.
 */
function FallbackStep({ question, url, action }: FallbackStepProps) {
  const stage = question.stage?.stage ?? '';
  const [opened, setOpened] = useState(false);
  /** How often the browser was sent to the page. */
  const [departures, setDepartures] = useState(0);
  /** The window inside the app is open: the user continues once it closes. */
  const [inApp, setInApp] = useState(false);
  const proxy = useLaunchProxy();
  const [choosing, setChoosing] = useState(false);
  /** Why the page did not open. */
  const [openFailure, setOpenFailure] = useState<string>();

  // Whoever comes back is most likely done, so the homeserver is asked then,
  // once. Where it says that they are not, the step just stays as it is.
  const [unasked, setUnasked] = useState(false);
  const cameBack = () => {
    if (question.busy) return;
    setUnasked(true);
    question.answer({ stage: 'fallback' });
  };
  useReturn(departures, cameBack);

  // Once the page is open, Continue takes the place of what opened it.
  const frame = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (opened && focusLost()) frame.current?.querySelector('button')?.focus();
  }, [opened]);

  const openInBrowser = () => {
    setChoosing(false);
    setOpenFailure(undefined);
    if (pagesOpenInSystemBrowser()) {
      // The system browser; it cannot tell the app when it is done. Not
      // opened when the user declined to.
      openExternalUrl(url).then(
        (shown) => {
          if (!shown) return;
          setOpened(true);
          setDepartures((times) => times + 1);
        },
        (error) => setOpenFailure(`Dirac could not open your browser: ${String(error)}`)
      );
      return;
    }
    // Without an address first: once the page shows, it has no way here.
    const page = window.open('about:blank', '_blank');
    if (!page) {
      setOpenFailure(
        'Your browser did not open the page. Allow Dirac to open pop-ups, then try again.'
      );
      return;
    }
    page.opener = null;
    page.location.href = url;
    setOpened(true);
    setDepartures((times) => times + 1);
  };
  const openInApp = () => {
    setChoosing(false);
    setOpenFailure(undefined);
    // The window cannot tell the app when it is done either: once it is
    // closed, they are back.
    setInApp(true);
    pageInApp(url).then(
      () => {
        setInApp(false);
        setOpened(true);
        cameBack();
      },
      (error) => {
        setInApp(false);
        const unavailable = inAppUnavailable(error);
        setOpenFailure(
          `The window inside Dirac cannot open: ${
            unavailable ?? String(error)
          }. You can use your browser instead.`
        );
      }
    );
  };
  const open = () => {
    if (proxy.state === 'known' && proxy.proxied) setChoosing(true);
    else openInBrowser();
  };

  const sso = stage === 'm.login.sso';
  return (
    <Box ref={frame} direction="Column" gap="400">
      <Text size="T300">
        {sso
          ? `Your homeserver asks you to confirm it is you with single sign-on before it ${action}.`
          : `Your homeserver asks for ${
              STAGE_NAMES[stage] ?? 'a step'
            } before it ${action}, on a page of its own.`}
      </Text>
      {opened && (
        <Text size="T300">Once you are done there, come back here and press Continue.</Text>
      )}
      {inApp && (
        <Text size="T300">Once you are done in the window inside Dirac, close it to continue.</Text>
      )}
      <Failure text={unasked ? undefined : failureOf(question)} />
      <Failure text={openFailure} />
      {proxy.state === 'failed' && !opened && (
        <>
          <Failure text="Dirac could not read its proxy settings, so it does not open the page: your browser might not use the proxy you set." />
          <Button variant="Secondary" fill="Soft" onClick={proxy.retry}>
            <Text size="B400">Try Again</Text>
          </Button>
        </>
      )}
      {choosing && (
        <ProxyChoice
          title="This Page and Your Proxy"
          inAppLabel="Open It Inside Dirac"
          onInApp={openInApp}
          onBrowser={openInBrowser}
          onCancel={() => setChoosing(false)}
        >
          <Text size="T300">
            Your web browser does not use the proxy you set in Dirac. If you open the page there,
            your homeserver (and a sign-in provider, if it sends you to one) see your own IP
            address.
          </Text>
          <Text size="T300">
            A window inside Dirac uses the proxy. It keeps no cookies, so you sign in again there
            even if your browser is signed in already.
          </Text>
        </ProxyChoice>
      )}
      {homeserverReachedThroughServer() && !opened && (
        <Text size="T300" data-testid="page-from-this-device">
          This page opens in this browser, not through the Dirac server: your homeserver (and a
          sign-in provider, if it sends you to one) see this device&apos;s IP address.
        </Text>
      )}
      {opened ? (
        <>
          <BusyButton
            question={question}
            label="Continue"
            onClick={() => {
              setUnasked(false);
              question.answer({ stage: 'fallback' });
            }}
            whileBusy={() => setUnasked(false)}
          />
          {/* Closed too early, it is opened anew. */}
          <Button
            variant="Secondary"
            fill="Soft"
            disabled={question.busy || inApp || proxy.state !== 'known'}
            onClick={open}
          >
            <Text size="B400">Open the Page Again</Text>
          </Button>
        </>
      ) : (
        <Button
          variant="Primary"
          disabled={question.busy || inApp || proxy.state !== 'known'}
          onClick={open}
          before={
            proxy.state === 'loading' && <Spinner size="200" variant="Primary" fill="Solid" />
          }
        >
          <Text size="B400">{sso ? 'Continue with Single Sign-On' : 'Open the Page'}</Text>
        </Button>
      )}
    </Box>
  );
}

function PasswordStep({
  question,
  action,
  submit,
}: {
  question: UiaQuestion;
  action: string;
  submit: string;
}) {
  const id = useId();
  const { busy } = question;
  const handlePassword: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (busy) return;
    const input = (evt.target as HTMLFormElement).passwordInput as HTMLInputElement | undefined;
    if (!input?.value) return;
    question.answer({ stage: 'm.login.password', password: input.value });
    // Once sent, the password stays in no field: not while the homeserver
    // answers, nor when it asks again.
    input.value = '';
  };
  return (
    <Box as="form" onSubmit={handlePassword} direction="Column" gap="400">
      <Text size="T300">{`Your homeserver asks for your password before it ${action}.`}</Text>
      <Box direction="Column" gap="100">
        <Text id={`${id}password`} size="L400">
          Password
        </Text>
        <PasswordInput
          aria-labelledby={`${id}password`}
          name="passwordInput"
          autoComplete="current-password"
          size="400"
          autoFocus
          required
          readOnly={busy}
        />
        <Failure text={failureOf(question)} />
      </Box>
      <Button
        type="submit"
        variant="Critical"
        aria-disabled={busy}
        before={busy && <Spinner size="200" variant="Critical" fill="Solid" />}
      >
        <Text size="B400">{submit}</Text>
      </Button>
    </Box>
  );
}

function TokenStep({ question }: { question: UiaQuestion }) {
  const id = useId();
  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (question.busy) return;
    const input = (evt.target as HTMLFormElement).retryTokenInput as HTMLInputElement;
    const token = input.value.trim();
    if (token) question.answer({ stage: 'm.login.registration_token', token });
  };
  return (
    <Box as="form" onSubmit={handleSubmit} direction="Column" gap="400">
      <Text size="T300">
        Please submit the registration token provided by your homeserver admin.
      </Text>
      <Box direction="Column" gap="100">
        <Text as="label" id={`${id}token`} size="L400">
          Registration Token
        </Text>
        <Input
          name="retryTokenInput"
          aria-labelledby={`${id}token`}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          variant="Background"
          size="500"
          outlined
          autoFocus
          required
          readOnly={question.busy}
        />
        <Failure text={failureOf(question)} />
      </Box>
      <BusyButton question={question} label="Continue" submit />
    </Box>
  );
}

/**
 * The stage with nothing to put in. The app answers it once by itself; when
 * the homeserver asks again, the user decides whether to go on.
 */
function DummyStep({ question, action }: { question: UiaQuestion; action: string }) {
  return (
    <Box direction="Column" gap="400">
      <Text size="T300">{`Your homeserver asks you to confirm before it ${action}.`}</Text>
      <Failure text={failureOf(question)} />
      <BusyButton
        question={question}
        label="Continue"
        onClick={() => question.answer({ stage: 'm.login.dummy' })}
      />
    </Box>
  );
}

function TermsStep({ question }: { question: UiaQuestion }) {
  const { policies, complete } = termsPolicies(question.ask, navigator.language);
  return (
    <Box direction="Column" gap="400">
      <Text size="T300">The homeserver asks you to accept its terms.</Text>
      {policies.map((policy) => (
        <Text key={policy.id} size="T300">
          <a href={policy.url} target="_blank" rel="noreferrer">
            {policy.name}
          </a>
        </Text>
      ))}
      <Failure text={failureOf(question)} />
      {complete ? (
        <BusyButton
          question={question}
          label="Accept"
          onClick={() => question.answer({ stage: 'm.login.terms' })}
        />
      ) : (
        <Failure text={TERMS_UNAVAILABLE} />
      )}
    </Box>
  );
}

function RecaptchaStep({ question }: { question: UiaQuestion }) {
  const publicKey = question.ask.params['m.login.recaptcha']?.public_key;
  if (typeof publicKey !== 'string') {
    return (
      <Box direction="Column" gap="400">
        <Text size="T300">No valid data found to proceed with ReCAPTCHA.</Text>
        <Button variant="Critical" fill="None" outlined onClick={() => question.answer(null)}>
          <Text size="B400">Cancel</Text>
        </Button>
      </Box>
    );
  }
  return (
    <Box direction="Column" gap="400">
      <Text size="T300">Please check the box below to proceed.</Text>
      <Failure text={failureOf(question)} />
      <LazyPartBoundary label="The CAPTCHA" show="message">
        <Suspense fallback={<Spinner size="200" variant="Secondary" />}>
          <ReCAPTCHA
            sitekey={publicKey}
            onChange={(response) => {
              if (response) question.answer({ stage: 'm.login.recaptcha', response });
            }}
          />
        </Suspense>
      </LazyPartBoundary>
      {question.busy && <Spinner size="200" variant="Secondary" />}
    </Box>
  );
}

function EmailStep({ question, email }: { question: UiaQuestion; email?: string }) {
  const id = useId();
  const sentTo = question.ask.emailSentTo;
  const handleSend: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (question.busy) return;
    const input = (evt.target as HTMLFormElement).retryEmailInput as HTMLInputElement;
    if (input.value.trim()) {
      question.answer({ stage: 'm.login.email.identity', sendTo: input.value });
    }
  };
  if (!sentTo) {
    return (
      <Box as="form" onSubmit={handleSend} direction="Column" gap="400">
        <Text size="T300">Please provide an email to send the verification request to.</Text>
        <Box direction="Column" gap="100">
          <Text as="label" id={`${id}email`} size="L400">
            Email
          </Text>
          <Input
            name="retryEmailInput"
            aria-labelledby={`${id}email`}
            autoComplete="email"
            type="email"
            variant="Background"
            size="500"
            outlined
            defaultValue={email}
            autoFocus
            required
            readOnly={question.busy}
          />
          <Failure text={failureOf(question)} />
        </Box>
        <BusyButton question={question} label="Send Verification Email" submit />
      </Box>
    );
  }
  return (
    <Box direction="Column" gap="400" data-testid="uia-email-sent">
      <Text size="H4">Verification Request Sent</Text>
      <Text size="T300">
        {`Please check your email "${sentTo}" and validate before continuing further.`}
      </Text>
      <Failure text={failureOf(question)} />
      <BusyButton
        question={question}
        label="Continue"
        onClick={() => question.answer({ stage: 'm.login.email.identity' })}
      />
    </Box>
  );
}

type UiaStepProps = {
  question: UiaQuestion;
  /** What the homeserver does once the user is through, as in "before it {action}". */
  action: string;
  /** The label of the button that sends a password. */
  submit?: string;
  /** The address the email stage offers to send its link to. */
  email?: string;
};
function Stage({ question, action, submit = 'Continue', email }: UiaStepProps) {
  const { stage } = question;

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
    // A step of its own for each page: what one opened never answers the
    // question of another.
    return (
      <FallbackStep
        key={`${stage.stage}\n${stage.fallback}`}
        question={question}
        url={stage.fallback}
        action={action}
      />
    );
  }
  switch (stage.stage) {
    case 'm.login.password':
      return <PasswordStep question={question} action={action} submit={submit} />;
    case 'm.login.registration_token':
      return <TokenStep question={question} />;
    case 'm.login.terms':
      return <TermsStep question={question} />;
    case 'm.login.recaptcha':
      // A new widget for each question: one the homeserver refused cannot
      // be ticked again.
      return <RecaptchaStep key={question.round} question={question} />;
    case 'm.login.dummy':
      return <DummyStep question={question} action={action} />;
    case 'm.login.email.identity':
      return <EmailStep question={question} email={email} />;
    default:
      return null;
  }
}

/**
 * One stage of a homeserver's questions: a form for each stage the app can
 * do itself, the homeserver's own page for single sign-on and the others,
 * or why none of its flows can be done here. The focus goes on with the
 * stages: into the field of the next, or to the next as a whole, where a key
 * pressed by habit answers nothing.
 */
export function UiaStep(props: UiaStepProps) {
  const { question } = props;
  const { round, stage } = question;
  const frame = useRef<HTMLDivElement>(null);
  const shown = useRef(round);
  useEffect(() => {
    if (shown.current === round) return;
    shown.current = round;
    if (focusLost()) frame.current?.focus();
  }, [round]);
  return (
    <Box
      ref={frame}
      tabIndex={-1}
      role="group"
      aria-label={stage && `Step ${stage.step} of ${stage.steps}`}
      style={{ outline: 'none' }}
      direction="Column"
    >
      <Stage {...props} />
    </Box>
  );
}
