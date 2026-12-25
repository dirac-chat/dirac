import React from 'react';
import { Box, Dialog, config } from 'folds';
import { UiaQuestion, UiaQuestionOverlay, UiaStep } from '../../components/uia';

type StepOverFormProps = {
  question: UiaQuestion;
  testId: string;
  /** What follows once the homeserver has what it asks for. */
  action: string;
  /** The address the form was given. */
  email?: string;
};

/** A step that the homeserver asks for before it does what a form was sent for. */
export function StepOverForm({ question, testId, action, email }: StepOverFormProps) {
  return (
    <UiaQuestionOverlay question={question}>
      <Dialog
        variant="Surface"
        data-testid={testId}
        data-round={question.round}
        data-busy={question.busy}
      >
        <Box direction="Column" style={{ padding: config.space.S400 }}>
          <UiaStep question={question} action={action} email={email} />
        </Box>
      </Dialog>
    </UiaQuestionOverlay>
  );
}
