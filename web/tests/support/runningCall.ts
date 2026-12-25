// The call that runs in the real app, for a suite that does to it what only a
// phone's shell does: a phone call that holds it. Loaded into the app's page
// from its dev server: `import('/tests/support/runningCall.ts')`.

import { getDefaultStore } from 'jotai';
import { callEmbedAtom } from '../../src/app/state/callEmbed';

export const runningCall = () => getDefaultStore().get(callEmbedAtom);

type Call = ReturnType<typeof runningCall>;

/** Resolves to the call once it is as asked for. */
export const untilCall = async (is: (call: Call) => unknown): Promise<Call> => {
  const deadline = Date.now() + 60_000;
  while (!is(runningCall())) {
    if (Date.now() > deadline) throw new Error('the call did not come to it');
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  return runningCall();
};
