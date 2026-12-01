import { useCallback, useRef, useState } from 'react';
import { AskHandler, BackendError } from '../../../backend/client';
import type { UiaAnswer, UiaAsk } from '../../../backend/protocol.gen';
import { ChosenStage, chooseStage } from './stage';

/**
 * The stages the app has a form for when an account's command asks; the
 * others go through the homeserver's pages.
 */
export const ACCOUNT_STAGES: ReadonlySet<string> = new Set(['m.login.password', 'm.login.dummy']);

/** The stages of a registration the app has a form for. */
export const REGISTER_STAGES: ReadonlySet<string> = new Set([
  'm.login.registration_token',
  'm.login.terms',
  'm.login.recaptcha',
  'm.login.email.identity',
  'm.login.dummy',
]);

/** The stage of a password reset: the link the homeserver mailed. */
export const RESET_PASSWORD_STAGES: ReadonlySet<string> = new Set(['m.login.email.identity']);

/** A question of the homeserver, waiting for the user. */
export type UiaQuestion = {
  ask: UiaAsk;
  /** Undefined when the app cannot get through any of the flows. */
  stage: ChosenStage | undefined;
  /** Sends the answer on; null gives up, which ends the command. */
  answer: (answer: UiaAnswer | null) => void;
  /** Answered, and waiting for the homeserver. */
  busy: boolean;
};

export type UiaRunOptions = {
  /** The stages the user gave answers for up front, whose flow comes first. */
  picked?: string[];
  /**
   * An answer the user already gave for a stage, such as on a form, sent
   * without asking. Not called again once the homeserver refused it.
   */
  given?: (ask: UiaAsk, stage: string) => UiaAnswer | undefined;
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

  const onAsk: AskHandler = useCallback(
    (ask, signal) =>
      new Promise((resolve) => {
        if (ask.kind !== 'uia') {
          resolve(null);
          return;
        }
        const stage = chooseStage(ask.data, native, options.current.picked);
        if (stage?.stage === 'm.login.dummy') {
          resolve({ stage: 'm.login.dummy' });
          return;
        }
        const given = stage && !ask.data.error && options.current.given?.(ask.data, stage.stage);
        if (given) {
          setQuestion((current) => current && { ...current, busy: true });
          resolve(given);
          return;
        }
        const withdrawn = () => {
          setQuestion(undefined);
          resolve(null);
        };
        signal.addEventListener('abort', withdrawn, { once: true });
        const answer = (answered: UiaAnswer | null) => {
          signal.removeEventListener('abort', withdrawn);
          if (answered === null) {
            gaveUp.current = true;
            setQuestion(undefined);
          } else {
            setQuestion((current) => current && { ...current, busy: true });
          }
          resolve(answered);
        };
        setQuestion({ ask: ask.data, stage, answer, busy: false });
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
      try {
        return await command(onAsk);
      } catch (error) {
        if (gaveUp.current && error instanceof BackendError && error.code === 'cancelled') {
          return undefined;
        }
        throw error;
      } finally {
        setQuestion(undefined);
      }
    },
    [onAsk]
  );

  return { question, run };
};
