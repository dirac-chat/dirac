import React, { ReactNode } from 'react';
import { UIAFlowOverlay } from '../UIAFlowOverlay';
import type { UiaQuestion } from './useUia';

type UiaQuestionOverlayProps = {
  question: UiaQuestion;
  children: ReactNode;
};

/**
 * The full-screen frame around one of the homeserver's questions: it shows
 * where the question is in the flow the app chose, and closing it gives the
 * question up.
 */
export function UiaQuestionOverlay({ question, children }: UiaQuestionOverlayProps) {
  return (
    <UIAFlowOverlay
      currentStep={question.stage?.step ?? 1}
      stepCount={question.stage?.steps ?? 1}
      onCancel={() => question.answer(null)}
    >
      {children}
    </UIAFlowOverlay>
  );
}
