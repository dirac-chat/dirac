import React, {
  FormEvent,
  ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Box, Button, Input, Spinner, Text, color } from 'folds';
import {
  inAppUnavailable,
  openExternalUrl,
  pageInApp,
  pagesOpenInSystemBrowser,
} from '../../utils/desktop';
import { useLaunchProxy } from '../../hooks/useLaunchProxy';
import { homeserverWords } from '../../pages/auth/homeserverWords';
import { tryAgainIn, waitInWords } from '../../pages/auth/tryAgainIn';
import { PasswordInput } from '../password-input';
import { ProxyChoice } from '../ProxyChoice';
import type { UiaQuestion } from './useUia';
import { TERMS_UNAVAILABLE, termsPolicies } from './terms';
import { homeserverReachedThroughServer } from '../../../backend/serverHost';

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
    // Nobody typed the one a form tried by itself.
    return question.answeredForUser ? undefined : 'That is not your password.';
  }
  return homeserverWords(error) ?? 'This verification step failed. Try again.';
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
  variant = 'Primary',
  onClick,
  whileBusy,
  submit,
  disabled = false,
}: {
  question: UiaQuestion;
  label: string;
  variant?: 'Primary' | 'Critical';
  onClick?: () => void;
  /** Pressed while the homeserver answers already. */
  whileBusy?: () => void;
  submit?: boolean;
  /** It would send nothing for now. */
  disabled?: boolean;
}) {
  const press = question.busy ? whileBusy : onClick;
  return (
    <Button
      type={submit ? 'submit' : 'button'}
      variant={variant}
      aria-disabled={question.busy || disabled}
      onClick={disabled ? undefined : press}
      before={question.busy && <Spinner size="200" variant={variant} fill="Solid" />}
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
            The sign-in window in Dirac uses your proxy. It doesn’t keep cookies, so you’ll need to
            sign in again even if you’re signed in through your browser.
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

/** A field of a step, with what the homeserver said of the last answer. */
function StepField({
  label,
  failure,
  children,
}: {
  label: string;
  failure: string | undefined;
  /** The field, with the ID its label names. */
  children: (id: string) => ReactNode;
}) {
  // The form behind the step may have a field of the same kind.
  const id = useId();
  return (
    <Box direction="Column" gap="100">
      <Text as="label" size="L400" htmlFor={id}>
        {label}
      </Text>
      {children(id)}
      <Failure text={failure} />
    </Box>
  );
}

/** Sends a step's form, unless the homeserver has yet to answer the last one. */
const sending = (question: UiaQuestion, send: () => void) => (evt: FormEvent) => {
  evt.preventDefault();
  if (!question.busy) send();
};

function PasswordStep({
  question,
  action,
  submit,
}: {
  question: UiaQuestion;
  action: string;
  submit: string;
}) {
  const field = useRef<HTMLInputElement>(null);
  const send = () => {
    const input = field.current;
    if (!input?.value) return;
    const password = input.value;
    // It stands nowhere while the homeserver answers, or asks again.
    input.value = '';
    question.answer({ stage: 'm.login.password', password });
  };
  return (
    <Box as="form" onSubmit={sending(question, send)} direction="Column" gap="400">
      <Text size="T300">{`Your homeserver asks for your password before it ${action}.`}</Text>
      <StepField label="Password" failure={failureOf(question)}>
        {(id) => (
          <PasswordInput
            ref={field}
            id={id}
            name="passwordInput"
            variant="Background"
            size="400"
            autoComplete="current-password"
            autoFocus
            required
            readOnly={question.busy}
          />
        )}
      </StepField>
      <BusyButton question={question} label={submit} variant="Critical" submit />
    </Box>
  );
}

function TokenStep({ question }: { question: UiaQuestion }) {
  const field = useRef<HTMLInputElement>(null);
  const send = () => {
    const token = field.current?.value.trim();
    if (token) question.answer({ stage: 'm.login.registration_token', token });
  };
  return (
    <Box as="form" onSubmit={sending(question, send)} direction="Column" gap="400">
      <Text size="T300">Enter the registration token from your homeserver administrator.</Text>
      <StepField label="Registration Token" failure={failureOf(question)}>
        {(id) => (
          <Input
            ref={field}
            id={id}
            name="retryTokenInput"
            variant="Background"
            size="500"
            outlined
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoFocus
            required
            readOnly={question.busy}
          />
        )}
      </StepField>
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

/** The longest a timer of the browser waits. */
const LONGEST_MS = 2 ** 31 - 1;

/**
 * Until when the homeserver wants the next mail to wait, which it said in its
 * answer to the last one, whatever was asked since; 0 once it may go.
 */
const useMailPause = ({ ask, round }: UiaQuestion): number => {
  const pause = ask.error?.retryAfterMs;
  const [until, setUntil] = useState(0);
  useLayoutEffect(() => {
    if (pause) setUntil(Date.now() + Math.min(pause, LONGEST_MS));
  }, [pause, round]);
  useEffect(() => {
    if (until === 0) return undefined;
    const timer = window.setTimeout(() => setUntil(0), until - Date.now());
    return () => window.clearTimeout(timer);
  }, [until]);
  return until;
};

const mailLimited = ({ ask }: UiaQuestion): boolean => ask.error?.errcode === 'M_LIMIT_EXCEEDED';

/** `failureOf` for a mail: a limit says how long it holds, and only for as long. */
const mailFailureOf = (question: UiaQuestion, paused: boolean): string | undefined => {
  const { error } = question.ask;
  if (!mailLimited(question)) return failureOf(question);
  if (error?.retryAfterMs && !paused) return undefined;
  return `Too many requests for a verification email. ${tryAgainIn(error?.retryAfterMs)}`;
};

const EMAIL = 'm.login.email.identity';

function MailLinkStep({ question, email }: { question: UiaQuestion; email?: string }) {
  const field = useRef<HTMLInputElement>(null);
  const paused = useMailPause(question) !== 0;
  const send = () => {
    const sendTo = field.current?.value.trim();
    if (sendTo && !paused) question.answer({ stage: EMAIL, sendTo });
  };
  return (
    <Box as="form" onSubmit={sending(question, send)} direction="Column" gap="400">
      <StepField label="Email" failure={mailFailureOf(question, paused)}>
        {(id) => (
          <Input
            ref={field}
            id={id}
            name="retryEmailInput"
            type="email"
            variant="Background"
            size="500"
            outlined
            autoComplete="email"
            defaultValue={email}
            autoFocus
            required
            readOnly={question.busy}
          />
        )}
      </StepField>
      <BusyButton question={question} label="Send Verification Email" disabled={paused} submit />
    </Box>
  );
}

/** Beside a button that waits for the homeserver's pause to be over. */
function ResendWait({ id, until }: { id: string; until: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <Text id={id} size="T200" priority="300">
      {`You can resend the email in ${waitInWords(until - now)}.`}
    </Text>
  );
}

function MailedStep({ question, address }: { question: UiaQuestion; address: string }) {
  const { round, busy } = question;
  /** The question at which the link was asked for once more. */
  const [again, setAgain] = useState<number>();
  const pausedUntil = useMailPause(question);
  const paused = pausedUntil !== 0;
  const waitId = useId();
  // The answer to the mail says how long itself, for as long as it is the last.
  const waitShown = paused && !mailLimited(question);
  const asking = busy && again === round;
  const mailed = !busy && again !== undefined && round > again && !question.ask.error;
  return (
    <Box direction="Column" gap="400" data-testid="uia-email-sent">
      <Text size="H4">Verification Request Sent</Text>
      <Text size="T300">{`Follow the instructions sent to ${address}, then select Continue.`}</Text>
      <Failure text={mailFailureOf(question, paused)} />
      <BusyButton
        question={{ ...question, busy: busy && !asking }}
        label="Continue"
        disabled={asking}
        onClick={() => {
          setAgain(undefined);
          question.answer({ stage: EMAIL });
        }}
      />
      <Button
        type="button"
        variant="Secondary"
        fill="Soft"
        aria-disabled={busy || paused}
        aria-describedby={waitShown ? waitId : undefined}
        onClick={() => {
          if (busy || paused) return;
          setAgain(round);
          question.answer({ stage: EMAIL, sendTo: address });
        }}
        before={asking && <Spinner size="200" variant="Secondary" />}
      >
        <Text size="B400">Resend Email</Text>
      </Button>
      {waitShown && <ResendWait id={waitId} until={pausedUntil} />}
      {/* There before its words are, or they would not be read out. */}
      <div role="status" style={{ display: 'contents' }}>
        {mailed && <Text size="T300">Dirac requested another verification email.</Text>}
      </div>
    </Box>
  );
}

/**
 * The link the homeserver mails: asked for first, then followed by the user,
 * who may have it mailed once more.
 */
function EmailStep({ question, email }: { question: UiaQuestion; email?: string }) {
  const { emailSentTo } = question.ask;
  if (emailSentTo === undefined) return <MailLinkStep question={question} email={email} />;
  return <MailedStep question={question} address={emailSentTo} />;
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
          {`Your homeserver requires a verification step Dirac doesn’t support (${asked}) before it ${action}. Nothing changed.`}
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
