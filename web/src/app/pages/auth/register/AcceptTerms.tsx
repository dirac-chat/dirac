import React, { Fragment } from 'react';
import { Box, Checkbox, Text } from 'folds';
import { TERMS_UNAVAILABLE, termsPolicies } from '../../../components/uia/terms';
import { Problem, fieldId } from '../formParts';

type Policies = ReturnType<typeof termsPolicies>['policies'];

/** Between two names of a list. */
const separator = (index: number, count: number): string => {
  if (index === 0) return '';
  return index === count - 1 ? ' and ' : ', ';
};

function PolicyLinks({ policies }: { policies: Policies }) {
  return policies.map(({ id, name, url }, index) => (
    <Fragment key={id}>
      {separator(index, policies.length)}
      <a href={url} target="_blank" rel="noreferrer">
        {name}
      </a>
    </Fragment>
  ));
}

type AcceptTermsProps = {
  terms: ReturnType<typeof termsPolicies>;
  accepted: boolean;
  onAccept: (accepted: boolean) => void;
  disabled: boolean;
};

/** The homeserver's own terms, accepted before the form is sent. */
export function AcceptTerms({ terms, accepted, onAccept, disabled }: AcceptTermsProps) {
  const { policies, complete } = terms;
  if (!complete) {
    return (
      <Box direction="Column" gap="200">
        {policies.length > 0 && (
          <Text size="T300">
            Available policies: <PolicyLinks policies={policies} />
          </Text>
        )}
        <Problem>{TERMS_UNAVAILABLE}</Problem>
      </Box>
    );
  }
  return (
    <Box alignItems="Center" gap="200">
      <Checkbox
        id={fieldId('termsInput')}
        name="termsInput"
        size="300"
        variant="Primary"
        aria-label="I accept the homeserver's terms"
        required
        checked={accepted}
        disabled={disabled}
        onClick={() => onAccept(!accepted)}
      />
      <Text size="T300">
        I accept the homeserver’s <PolicyLinks policies={policies} />.
      </Text>
    </Box>
  );
}
