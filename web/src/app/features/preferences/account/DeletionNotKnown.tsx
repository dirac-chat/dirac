import React from 'react';
import { Box, Text } from 'folds';
import { Problem } from '../useAct';

export { unresolvedDeletion } from './deletion';

/** How this device's session stands since the deletion was asked for. */
export type SessionSince = 'working' | 'ended' | 'expired' | 'startFailed';

const SINCE: Record<SessionSince, string> = {
  working: 'the account still works on this device for now',
  ended: 'this device has since been signed out',
  expired: "this device's session has since expired",
  startFailed: 'Dirac has since been unable to start the account on this device',
};

/**
 * Said wherever an account can be removed from this device while nobody
 * knows whether its homeserver deleted it. `page`: it was to be deleted on
 * its provider's page.
 */
export function DeletionNotKnown({
  who,
  page,
  since,
}: {
  who: string;
  page: boolean;
  since: SessionSince;
}) {
  return (
    <Box direction="Column" gap="300" data-testid="deletion-not-known">
      <Text size="H5">{`Dirac does not know whether ${who} was deleted.`}</Text>
      <Text size="T300">
        {page
          ? `You opened your provider’s website to delete this account, and ${SINCE[since]}. Dirac can’t confirm deletions made there.`
          : `Dirac didn’t receive confirmation, and ${SINCE[since]}.`}
      </Text>
      <Text size="T300">
        If you can sign in again, the account still exists. A failed sign-in doesn’t prove the
        account was deleted.
      </Text>
      <Problem>
        If you remove it from this device, you may lose encrypted messages whose keys are only here,
        even if the account still exists.
      </Problem>
    </Box>
  );
}

/** Says that a deleted account is still on this device, and why. */
export function RemoveFailedText({
  who,
  error,
  unrecorded,
}: {
  who: string;
  error?: { message: string };
  /** The deletion is not noted here either: a restart would not know of it. */
  unrecorded: boolean;
}) {
  const why = error ? ` (${error.message})` : '';
  return (
    <Box direction="Column" gap="200">
      <Text>{`Your homeserver deleted ${who}.`}</Text>
      <Text size="T300">
        {unrecorded
          ? `Dirac couldn’t save the deletion confirmation${why}. Your data is still on this device. Try again before closing Dirac. After a restart, Dirac won’t know whether the account was deleted.`
          : `Dirac couldn’t finish removing the account from this device${why}. It will try again the next time it starts.`}
      </Text>
    </Box>
  );
}
