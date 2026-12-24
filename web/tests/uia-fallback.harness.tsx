// The step of a homeserver's questions that it does on a page of its own,
// with questions the suite (`uia-fallback.browser.mjs`) asks one after the
// other, and the answers recorded.

import './uia-fallback.tauri';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import { UiaStep } from '../src/app/components/uia/UiaStep';
import { UiaQuestionOverlay } from '../src/app/components/uia/UiaQuestionOverlay';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import type { UiaQuestion } from '../src/app/components/uia/useUia';
import type { UiaAnswer } from '../src/backend/protocol.gen';
import { setExternalUrlConfirmationHandler } from '../src/app/utils/desktop';

type Asked = {
  stage: string;
  fallback: string;
  round: number;
  step: number;
  steps: number;
  error?: string;
};

let show: ((asked: Asked) => void) | undefined;
let again: ((error: string) => void) | undefined;

type Answered = { round: number; stage: string; answer: UiaAnswer | null };

const api = {
  answers: [] as Answered[],
  /** What the app's prompt before opening a link answers. */
  confirm: true,
  ask: (stage: string, fallback: string, round: number, step = 1, steps = 2) => {
    show?.({ stage, fallback, round, step, steps });
  },
  /** The homeserver asks the same again, as it does where the step is not through. */
  refuse: (error: string) => again?.(error),
};

setExternalUrlConfirmationHandler(async () => api.confirm);
document.documentElement.classList.add(configClass, varsClass);

function Harness() {
  const [asked, setAsked] = useState<Asked>();
  show = setAsked;
  again = (error) => setAsked((before) => before && { ...before, error, round: before.round + 1 });
  if (!asked) return null;
  const question: UiaQuestion = {
    ask: {
      flows: [['m.login.recaptcha', 'm.login.terms']],
      completed: [],
      params: {},
      fallback: { [asked.stage]: asked.fallback },
      ...(asked.error && { error: { errcode: 'M_UNAUTHORIZED', message: asked.error } }),
    },
    round: asked.round,
    stage: { stage: asked.stage, fallback: asked.fallback, step: asked.step, steps: asked.steps },
    answer: (answer) => api.answers.push({ round: asked.round, stage: asked.stage, answer }),
    busy: false,
  };
  // Framed as the registration and reset pages frame a question.
  return (
    <ScreenSizeProvider value={ScreenSize.Desktop}>
      <UiaQuestionOverlay question={question}>
        <UiaStep question={question} action="creates your account" />
      </UiaQuestionOverlay>
    </ScreenSizeProvider>
  );
}

declare global {
  interface Window {
    uiaHarness: typeof api;
  }
}
window.uiaHarness = api;
createRoot(document.getElementById('root') as HTMLElement).render(<Harness />);
