import { useCallback, useEffect, useRef, useState } from 'react';
import { AskHandler, BackendError } from '../../../backend/client';
import type { UiaAnswer, UiaAsk } from '../../../backend/protocol.gen';
import { ChosenStage, chooseStage } from './stage';

/**
 * The stages the app has a form for when an account's command asks; the
 * others go through the homeserver's pages.
 */
export const ACCOUNT_STAGES: ReadonlySet<string> = new Set(['m.login.password', 'm.login.dummy']);

/** Registration stages handled in the app. CAPTCHA uses the homeserver page
 * so its provider scripts stay outside the app's origin. */
export const REGISTER_STAGES: ReadonlySet<string> = new Set([
  'm.login.registration_token',
  'm.login.terms',
  'm.login.email.identity',
  'm.login.dummy',
]);

/**
 * The stages of a password reset: the link the homeserver mailed, and the
 * password, which some homeservers ask for after it.
 */
export const RESET_PASSWORD_STAGES: ReadonlySet<string> = new Set([
  'm.login.email.identity',
  'm.login.password',
]);

/** A question of the homeserver, waiting for the user. */
export type UiaQuestion = {
  ask: UiaAsk;
  /** Counts the questions of a command, to tell one asked again from the last. */
  round: number;
  /** Undefined when the app cannot get through any of the flows. */
  stage: ChosenStage | undefined;
  /** Sends the answer on; null gives up, which ends the command. */
  answer: (answer: UiaAnswer | null) => void;
  /** Answered, and waiting for the homeserver. */
  busy: boolean;
  /**
   * The last answer was given for the user (`UiaRunOptions.given`), who may
   * not know of it: what the homeserver says of it is not about something
   * they typed in this step.
   */
  answeredForUser?: boolean;
};

export type UiaRunOptions = {
  /** The stages the user gave answers for up front, whose flow comes first. */
  picked?: string[];
  /**
   * An answer the user already gave for a stage, such as on a form, sent
   * without asking, once per stage of a round of questions: a question that
   * comes again unchanged, or with the homeserver's complaint, goes to the
   * user.
   */
  given?: (ask: UiaAsk, stage: string) => UiaAnswer | undefined;
};

/**
 * Names a question as the homeserver put it: the same session, stage and
 * completed stages are the same question, asked again.
 */
export const questionKey = (ask: UiaAsk, stage: string): string =>
  JSON.stringify([ask.session ?? null, stage, [...ask.completed].sort()]);

/**
 * The answer to send without asking the user, if any: `candidate`, unless
 * the homeserver complained about the last answer or this question was
 * answered for the user before. Records the question in `answered`.
 */
export const answerForUser = (
  ask: UiaAsk,
  stage: string | undefined,
  candidate: UiaAnswer | undefined,
  answered: Set<string>
): UiaAnswer | undefined => {
  if (!stage || !candidate || ask.error) return undefined;
  const key = questionKey(ask, stage);
  if (answered.has(key)) return undefined;
  answered.add(key);
  return candidate;
};

export type Uia = {
  /** The question on screen, if any. */
  question: UiaQuestion | undefined;
  /**
   * Runs a command whose homeserver may ask who is there, handing it what
   * answers the questions. Resolves to undefined when the user gave up.
   */
  run: <T>(
    command: (onAsk: AskHandler) => Promise<T>,
    options?: UiaRunOptions
  ) => Promise<T | undefined>;
};

/**
 * Puts the homeserver's questions of a command to the user, one stage at a
 * time, for a component to show with `UiaStep`. `native` are the stages
 * the app has a form for.
 */
export const useUia = (native: ReadonlySet<string> = ACCOUNT_STAGES): Uia => {
  const [question, setQuestion] = useState<UiaQuestion>();
  const gaveUp = useRef(false);
  const options = useRef<UiaRunOptions>({});
  /** The questions of this command answered without asking the user. */
  const answeredForUser = useRef(new Set<string>());
  /** Whether the last answer sent was one of those. */
  const lastForUser = useRef(false);
  const round = useRef(0);
  /** Gives up the question on screen; called when the component goes. */
  const open = useRef<(() => void) | undefined>(undefined);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Nobody is left to answer: the command fails `cancelled` and lets go
      // of whatever it holds.
      open.current?.();
      open.current = undefined;
    };
  }, []);

  const onAsk: AskHandler = useCallback(
    (ask, signal) =>
      new Promise((resolve) => {
        if (ask.kind !== 'uia' || !mounted.current) {
          resolve(null);
          return;
        }
        round.current += 1;
        const stage = chooseStage(ask.data, native, options.current.picked);
        // Answered for the user once per question; asked again, it is theirs.
        const candidate: UiaAnswer | undefined =
          stage?.stage === 'm.login.dummy'
            ? { stage: 'm.login.dummy' }
            : stage && options.current.given?.(ask.data, stage.stage);
        const automatic = answerForUser(ask.data, stage?.stage, candidate, answeredForUser.current);
        const lastAnsweredForUser = lastForUser.current;
        lastForUser.current = !!automatic;
        if (automatic) {
          setQuestion((current) => current && { ...current, busy: true });
          resolve(automatic);
          return;
        }

        // Gives the question up; set once `answer` exists.
        let giveUp: () => void = () => undefined;
        const withdrawn = () => {
          if (open.current === giveUp) open.current = undefined;
          setQuestion(undefined);
          resolve(null);
        };
        const answer = (answered: UiaAnswer | null) => {
          signal.removeEventListener('abort', withdrawn);
          if (open.current === giveUp) open.current = undefined;
          if (answered === null) {
            gaveUp.current = true;
            setQuestion(undefined);
          } else {
            setQuestion((current) => current && { ...current, busy: true });
          }
          resolve(answered);
        };
        giveUp = () => answer(null);
        signal.addEventListener('abort', withdrawn, { once: true });
        open.current = giveUp;
        setQuestion({
          ask: ask.data,
          round: round.current,
          stage,
          answer,
          busy: false,
          answeredForUser: lastAnsweredForUser,
        });
      }),
    [native]
  );

  const run = useCallback(
    async <T>(
      command: (handler: AskHandler) => Promise<T>,
      runOptions: UiaRunOptions = {}
    ): Promise<T | undefined> => {
      gaveUp.current = false;
      options.current = runOptions;
      answeredForUser.current = new Set();
      lastForUser.current = false;
      try {
        return await command(onAsk);
      } catch (error) {
        if (gaveUp.current && error instanceof BackendError && error.code === 'cancelled') {
          return undefined;
        }
        throw error;
      } finally {
        // The options hold what the form was given, passwords among it: not
        // a moment longer than the command.
        options.current = {};
        if (mounted.current) setQuestion(undefined);
      }
    },
    [onAsk]
  );

  return { question, run };
};
