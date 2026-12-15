import React from 'react';
import { Text } from 'folds';

/** Dirac's terms of use, served with the web client. */
export const TERMS_URL = 'https://app.dirac.chat/terms.html';

/** Under sign-in and registration: going on accepts Dirac's terms of use. */
export function TermsNotice() {
  return (
    <Text size="T200" priority="300" align="Center" data-testid="terms-notice">
      By continuing, you agree to Dirac&apos;s{' '}
      <a href={TERMS_URL} rel="noreferrer noopener" target="_blank">
        Terms of Use
      </a>
      .
    </Text>
  );
}
