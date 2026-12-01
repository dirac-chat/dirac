import { useCallback, useRef, useState } from 'react';
import { AskHandler, BackendError } from '../../../backend/client';
import type { UiaAnswer, UiaAsk } from '../../../backend/protocol.gen';
import { ChosenStage, chooseStage } from './stage';

/** The stages the app has a form for; the others go through the homeserver's pages. */
export const NATIVE_STAGES: ReadonlySet<string> = new Set(['m.login.password', 'm.login.dummy']);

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

export type Uia = {
  /** The question on screen, if any. */
  question: UiaQuestion | undefined;
  /**
   * Runs a command whose homeserver may ask who is there, handing it what
   * answers the questions. Resolves to undefined when the user gave up.
   */
  run: <T>(command: (onAsk: AskHandler) => Promise<T>) => Promise<T | undefined>;
};

/**
 * Puts the homeserver's questions of a command to the user, one stage at a
 * time, for a component to show with `UiaStep`.
 */
export const useUia = (): Uia => {
  const [question, setQuestion] = useState<UiaQuestion>();
  const gaveUp = useRef(false);

  const onAsk: AskHandler = useCallback(
    (ask, signal) =>
      new Promise((resolve) => {
        if (ask.kind !== 'uia') {
          resolve(null);
          return;
        }
        const stage = chooseStage(ask.data, NATIVE_STAGES);
        if (stage?.stage === 'm.login.dummy') {
          resolve({ stage: 'm.login.dummy' });
          return;
        }
        const withdrawn = () => {
          setQuestion(undefined);
          resolve(null);
        };
        signal.addEventListener('abort', withdrawn, { once: true });
        const answer = (given: UiaAnswer | null) => {
          signal.removeEventListener('abort', withdrawn);
          if (given === null) {
            gaveUp.current = true;
            setQuestion(undefined);
          } else {
            setQuestion((current) => current && { ...current, busy: true });
          }
          resolve(given);
        };
        setQuestion({ ask: ask.data, stage, answer, busy: false });
      }),
    []
  );

  const run = useCallback(
    async <T>(command: (handler: AskHandler) => Promise<T>): Promise<T | undefined> => {
      gaveUp.current = false;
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
